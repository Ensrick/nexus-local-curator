"""Local curation relay bridging the extension and any assistant.

Loopback-only HTTP server on 127.0.0.1:38492. The Firefox extension POSTs the
visible listing page to /page and polls /decisions for queued keep/skip calls.
An assistant (any model, any tool) reads the spool directory and writes
decisions-pending.json; see RELAY.md and ASSISTANT_PROMPT.md beside this file.

Run:  py -3 scripts/curation-relay.py [spool_dir]
Normally started by the NexusCurationRelay Scheduled Task (relay-ensure.ps1),
not by hand. Safe to invoke while another instance is up: it probes the port
and exits 0 instead of double-binding.

Endpoints
  POST /page        extension -> spool/page-latest.json (+ pages.log.jsonl)
  GET  /decisions   serves decisions-pending.json and renames it to
                    decisions-applied-<stamp>.json. CONSUMES the queue: never
                    call it as a health probe.
  GET  /health      JSON status, side-effect free. Use this to probe.
  GET  /author-decisions, POST /author-decisions/ack
                    durable author queue (extension only; see RELAY.md).
                    Protocol 2 clients also receive `included` rows (owner
                    Unexclude); older clients see and acknowledge only the
                    `blocked` rows, so they can never drop an Unexclude.
  GET  /ping        legacy probe, {"ok": true}

Files in the spool: relay.log (rotated at 1 MB), relay.pid.
"""
import hashlib, json, os, re, socket, sys, threading, time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from author_queue import locked, QueueBusy

PORT = 38492
SPOOL = sys.argv[1] if len(sys.argv) > 1 else os.path.join(
    os.environ.get("TEMP", "."), "nlc-relay")
os.makedirs(SPOOL, exist_ok=True)
PAGE_LATEST = os.path.join(SPOOL, "page-latest.json")
EXPORT_LATEST = os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))),
                             "exports", "latest-page.json")
PAGE_LOG = os.path.join(SPOOL, "pages.log.jsonl")
PENDING = os.path.join(SPOOL, "decisions-pending.json")
AUTHOR_PENDING = os.path.join(SPOOL, "author-decisions-pending.json")
AUTHOR_QUEUE_LOCK = threading.Lock()
LOG = os.path.join(SPOOL, "relay.log")
PIDFILE = os.path.join(SPOOL, "relay.pid")
LAST_SIG = [""]
STARTED = time.time()
STATS = {"pages": 0, "decisions_served": 0, "last_page_at": None,
         "last_decisions_at": None, "errors": 0,
         "extension_version": None, "extension_author_protocol": None,
         "extension_seen_at": None}
# Author rows an older (protocol 1) extension may receive. Everything else
# waits for a protocol 2 extension.
PROTOCOL1_STATUSES = ("blocked",)
AUTHOR_INCLUDE_PROTOCOL = 2


def log(msg):
    """Append to relay.log; also print when a console exists (pyw has none)."""
    line = time.strftime("%Y-%m-%d %H:%M:%S ") + msg + "\n"
    try:
        if os.path.exists(LOG) and os.path.getsize(LOG) > 1_000_000:
            os.replace(LOG, LOG + ".1")
        with open(LOG, "a", encoding="utf-8") as f:
            f.write(line)
    except Exception:
        pass
    if sys.stdout:
        try:
            sys.stdout.write(line)
            sys.stdout.flush()
        except Exception:
            pass


def port_in_use():
    s = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
    s.settimeout(1.0)
    try:
        s.connect(("127.0.0.1", PORT))
        return True
    except OSError:
        return False
    finally:
        s.close()


def take_pending():
    if not os.path.exists(PENDING):
        return None
    try:
        body = open(PENDING, "rb").read()
        json.loads(body)
    except Exception:
        return None
    os.replace(PENDING, os.path.join(
        SPOOL, time.strftime("decisions-applied-%Y%m%d-%H%M%S.json")))
    return body


def encode_author_rows(rows):
    """Byte-exact encoding used by the queue writers (queue-author-decisions.py)."""
    return (json.dumps(rows, ensure_ascii=True, indent=1) + "\n").encode("utf-8")


def author_view(raw, rows, protocol):
    """(rows, batchId) a client of `protocol` may apply; ([], None) for nothing.

    The full batch keeps its historical id, sha256 of the file bytes. A
    protocol 1 view of a mixed batch is hashed over its own exact encoding so
    its acknowledgement retires only the rows that client actually applied.
    """
    if protocol >= AUTHOR_INCLUDE_PROTOCOL:
        view = rows
    else:
        view = [r for r in rows if isinstance(r, dict) and r.get("status") in PROTOCOL1_STATUSES]
    if not view:
        return [], None
    if len(view) == len(rows):
        return view, hashlib.sha256(raw).hexdigest()
    return view, hashlib.sha256(encode_author_rows(view)).hexdigest()


def author_counts():
    try:
        with open(AUTHOR_PENDING, "rb") as f:
            rows = json.loads(f.read())
    except Exception:
        return None
    if not isinstance(rows, list):
        return None
    counts = {}
    for r in rows:
        status = str(r.get("status") if isinstance(r, dict) else "invalid")
        counts[status] = counts.get(status, 0) + 1
    return counts


def page_summary():
    try:
        page = json.load(open(PAGE_LATEST, encoding="utf-8"))
    except Exception:
        return None
    return {"url": page.get("url"), "reportedAt": page.get("reportedAt"),
            "receivedAt": page.get("receivedAt"),
            "mods": len(page.get("mods") or [])}


class Handler(BaseHTTPRequestHandler):
    def log_message(self, fmt, *args):
        pass

    def _reply(self, code, body=b"", content_type="application/json"):
        self.send_response(code)
        self.send_header("Content-Type", content_type)
        self.send_header("Content-Length", str(len(body)))
        # Never expose the private author list through permissive website CORS.
        origin = self.headers.get("Origin", "")
        author_route = self.path.startswith("/author-decisions")
        if not author_route:
            self.send_header("Access-Control-Allow-Origin", "*")
        elif re.fullmatch(r"moz-extension://[a-f0-9-]+", origin):
            self.send_header("Access-Control-Allow-Origin", origin)
        self.send_header("Cache-Control", "no-store")
        self.send_header("Access-Control-Allow-Methods", "GET, POST, OPTIONS")
        self.send_header("Access-Control-Allow-Headers",
                         "Content-Type, X-NLC-Author-Relay, X-NLC-Author-Protocol, X-NLC-Extension-Version")
        self.end_headers()
        if body:
            self.wfile.write(body)

    def do_OPTIONS(self):
        self._reply(204)

    def do_POST(self):
        try:
            self._post()
        except Exception as e:
            STATS["errors"] += 1
            log(f"[error] POST {self.path}: {e!r}")
            try:
                self._reply(500)
            except Exception:
                pass

    def _post(self):
        if self.path == "/author-decisions/ack":
            if not self._author_client():
                return self._reply(403)
            self._note_extension()
            length = int(self.headers.get("Content-Length") or 0)
            if not 0 < length <= 1024:
                return self._reply(400)
            try:
                acknowledgement = json.loads(self.rfile.read(length))
            except (ValueError, TypeError):
                return self._reply(400)
            try:
                with AUTHOR_QUEUE_LOCK, locked(AUTHOR_PENDING):
                    return self._ack_author_queue(acknowledgement)
            except QueueBusy:
                return self._reply(409)
        if self.path != "/page":
            return self._reply(404)
        length = int(self.headers.get("Content-Length") or 0)
        if length <= 0 or length > 4_000_000:
            return self._reply(400)
        raw = self.rfile.read(length)
        try:
            page = json.loads(raw)
        except Exception:
            return self._reply(400)
        page["receivedAt"] = time.strftime("%Y-%m-%dT%H:%M:%S")
        sig = str(page.get("url", "")) + "|" + ",".join(
            "%s:%s" % (m.get("modId"), m.get("decision")) for m in page.get("mods") or [])
        # Every click refreshes the latest export, including repeat clicks on
        # the same page. Keep the spool copy for existing review tools.
        for destination in (PAGE_LATEST, EXPORT_LATEST):
            os.makedirs(os.path.dirname(destination), exist_ok=True)
            tmp = destination + ".tmp"
            with open(tmp, "w", encoding="utf-8") as f:
                json.dump(page, f, ensure_ascii=False, indent=2)
            os.replace(tmp, destination)
        STATS["last_page_at"] = page["receivedAt"]
        if sig != LAST_SIG[0]:
            LAST_SIG[0] = sig
            with open(PAGE_LOG, "a", encoding="utf-8") as f:
                f.write(json.dumps(page, ensure_ascii=False) + "\n")
            STATS["pages"] += 1
            log(f"[page] {len(page.get('mods') or [])} mods  {page.get('url','')[:100]}")
        # Pending decisions are served only via GET /decisions: piggybacking on
        # this response would be silently discarded by extensions before 0.14.3.
        return self._reply(204)

    def _ack_author_queue(self, acknowledgement):
        if not isinstance(acknowledgement, dict):
            return self._reply(400)
        if not os.path.exists(AUTHOR_PENDING):
            return self._reply(409)
        with open(AUTHOR_PENDING, "rb") as f:
            raw = f.read()
        batch_id = acknowledgement.get("batchId")
        destination = os.path.join(SPOOL, "author-decisions-applied-" + time.strftime("%Y%m%d-%H%M%S") + "-" + str(batch_id)[:12] + ".json")
        if batch_id == hashlib.sha256(raw).hexdigest():
            os.replace(AUTHOR_PENDING, destination)
        else:
            # A protocol 1 client acknowledged its blocked-only view: retire
            # exactly those rows and keep the rest (Unexcludes) queued.
            try:
                rows = json.loads(raw)
            except ValueError:
                return self._reply(409)
            if not isinstance(rows, list):
                return self._reply(409)
            view, view_id = author_view(raw, rows, 1)
            if not view or len(view) == len(rows) or batch_id != view_id:
                return self._reply(409)
            rest = [r for r in rows if not (isinstance(r, dict) and r.get("status") in PROTOCOL1_STATUSES)]
            with open(destination, "wb") as f:
                f.write(encode_author_rows(view))
            tmp = AUTHOR_PENDING + ".ack.tmp"
            with open(tmp, "wb") as f:
                f.write(encode_author_rows(rest))
            os.replace(tmp, AUTHOR_PENDING)
        with open(destination + ".ack.json", "w", encoding="utf-8") as f:
            json.dump({"receivedAt": time.strftime("%Y-%m-%dT%H:%M:%S"), **acknowledgement}, f)
        log("[author-decisions] browser acknowledged durable local storage")
        return self._reply(204)

    def do_GET(self):
        try:
            self._get()
        except Exception as e:
            STATS["errors"] += 1
            log(f"[error] GET {self.path}: {e!r}")
            try:
                self._reply(500)
            except Exception:
                pass

    def _get(self):
        if self.path == "/author-decisions":
            if not self._author_client():
                return self._reply(403)
            self._note_extension()
            with AUTHOR_QUEUE_LOCK:
                if not os.path.exists(AUTHOR_PENDING):
                    return self._reply(200, b'{"decisions": []}')
                with open(AUTHOR_PENDING, "rb") as f:
                    raw = f.read()
                decisions = json.loads(raw)
                if not isinstance(decisions, list):
                    return self._reply(500)
                view, batch_id = author_view(raw, decisions, self._author_protocol())
                if not view:
                    return self._reply(200, b'{"decisions": []}')
                body = {"batchId": batch_id, "decisions": view}
            return self._reply(200, json.dumps(body).encode("utf-8"))
        if self.path == "/ping":
            return self._reply(200, b'{"ok": true}')
        if self.path == "/health":
            body = {"ok": True, "pid": os.getpid(), "port": PORT, "spool": SPOOL,
                    "started": time.strftime("%Y-%m-%dT%H:%M:%S", time.localtime(STARTED)),
                    "uptime_s": int(time.time() - STARTED),
                    "pending": os.path.exists(PENDING),
                    "author_pending": os.path.exists(AUTHOR_PENDING),
                    "author_protocol": 1,
                    "author_include_protocol": AUTHOR_INCLUDE_PROTOCOL,
                    "author_pending_counts": author_counts(),
                    "page_latest": page_summary(), **STATS}
            return self._reply(200, json.dumps(body).encode("utf-8"))
        if self.path != "/decisions":
            return self._reply(404)
        body = take_pending()
        if body is None:
            return self._reply(200, b"[]")
        n = len(json.loads(body))
        STATS["decisions_served"] += n
        STATS["last_decisions_at"] = time.strftime("%Y-%m-%dT%H:%M:%S")
        log(f"[decisions] served {n}")
        return self._reply(200, body)

    def _author_protocol(self):
        value = str(self.headers.get("X-NLC-Author-Protocol", "") or "")
        return int(value) if re.fullmatch(r"[1-9]\d{0,2}", value) else 1

    def _note_extension(self):
        # Lets /health show which extension build is polling, so a deployment
        # can be confirmed without touching Firefox or its storage.
        version = str(self.headers.get("X-NLC-Extension-Version", "") or "")
        if re.fullmatch(r"\d{1,4}(?:\.\d{1,6}){0,3}", version):
            STATS["extension_version"] = version
        STATS["extension_author_protocol"] = self._author_protocol()
        STATS["extension_seen_at"] = time.strftime("%Y-%m-%dT%H:%M:%S")

    def _author_client(self):
        # Browser pages cannot forge Origin, and cannot send our custom header
        # cross-origin without a preflight that receives no website CORS grant.
        origin = self.headers.get("Origin", "")
        return self.headers.get("X-NLC-Author-Relay") == "1" and (
            not origin or bool(re.fullmatch(r"moz-extension://[a-f0-9-]+", origin)))


class Server(ThreadingHTTPServer):
    # HTTPServer sets allow_reuse_address; on Windows that lets a second
    # process bind the same port and silently steal traffic. Fail instead.
    allow_reuse_address = False
    daemon_threads = True


def main():
    if port_in_use():
        log(f"relay already listening on 127.0.0.1:{PORT}; exiting (pid {os.getpid()})")
        return 0
    try:
        srv = Server(("127.0.0.1", PORT), Handler)
    except OSError as e:
        log(f"bind failed on 127.0.0.1:{PORT}: {e}")
        return 1
    try:
        with open(PIDFILE, "w", encoding="utf-8") as f:
            f.write(str(os.getpid()))
    except Exception:
        pass
    log(f"curation relay on 127.0.0.1:{PORT}  spool={SPOOL}  pid={os.getpid()}")
    try:
        srv.serve_forever()
    except Exception as e:
        log(f"server died: {e!r}")
        raise
    finally:
        try:
            if open(PIDFILE, encoding="utf-8").read().strip() == str(os.getpid()):
                os.remove(PIDFILE)
        except Exception:
            pass
        log("relay stopped")
    return 0


if __name__ == "__main__":
    sys.exit(main())
