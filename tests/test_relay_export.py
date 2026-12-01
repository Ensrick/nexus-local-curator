"""Regression check for the agent-facing latest-page export."""

import importlib.util
import io
import json
import pathlib
import sys
import tempfile
import unittest


SCRIPT = pathlib.Path(__file__).resolve().parents[1] / "scripts" / "curation-relay.py"
sys.path.insert(0, str(SCRIPT.parent))
SPEC = importlib.util.spec_from_file_location("curation_relay", SCRIPT)
relay = importlib.util.module_from_spec(SPEC)
original_argv = sys.argv
try:
    sys.argv = [str(SCRIPT)]
    SPEC.loader.exec_module(relay)
finally:
    sys.argv = original_argv


class FakeRequest:
    def __init__(self, page):
        body = json.dumps(page).encode("utf-8")
        self.path = "/page"
        self.headers = {"Content-Length": str(len(body))}
        self.rfile = io.BytesIO(body)

    def _reply(self, code, body=b"", content_type="application/json"):
        return code


class ExportTests(unittest.TestCase):
    def test_repeat_click_overwrites_latest_export(self):
        with tempfile.TemporaryDirectory() as folder:
            root = pathlib.Path(folder)
            old = relay.PAGE_LATEST, relay.EXPORT_LATEST, relay.PAGE_LOG, relay.log
            try:
                relay.PAGE_LATEST = str(root / "spool" / "page-latest.json")
                relay.EXPORT_LATEST = str(root / "exports" / "latest-page.json")
                relay.PAGE_LOG = str(root / "spool" / "pages.log.jsonl")
                relay.log = lambda message: None
                relay.LAST_SIG[0] = ""
                page = {"url": "https://www.nexusmods.com/games/skyrimspecialedition/mods",
                        "mods": [{"modId": "123", "title": "Example"}],
                        "reportedAt": "2026-09-22T01:00:00Z"}
                self.assertEqual(relay.Handler._post(FakeRequest(page)), 204)
                first = json.loads(pathlib.Path(relay.EXPORT_LATEST).read_text(encoding="utf-8"))
                page["reportedAt"] = "2026-09-22T01:01:00Z"
                self.assertEqual(relay.Handler._post(FakeRequest(page)), 204)
                second = json.loads(pathlib.Path(relay.EXPORT_LATEST).read_text(encoding="utf-8"))
                spool = json.loads(pathlib.Path(relay.PAGE_LATEST).read_text(encoding="utf-8"))
                self.assertNotEqual(first["reportedAt"], second["reportedAt"])
                self.assertEqual(second, spool)
                self.assertEqual(len(pathlib.Path(relay.PAGE_LOG).read_text(encoding="utf-8").splitlines()), 1)
            finally:
                relay.PAGE_LATEST, relay.EXPORT_LATEST, relay.PAGE_LOG, relay.log = old


if __name__ == "__main__":
    unittest.main()
