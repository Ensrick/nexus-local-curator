"""Queue curation decisions for the extension to apply.

  py -3 scripts/queue-decisions.py skip 40337 48059
  py -3 scripts/queue-decisions.py unreviewed 44309      # clear a decision
  py -3 scripts/queue-decisions.py skip --keeps-pass 62271 5165

Writes decisions-pending.json into the relay spool; curation-relay.py serves it
on the extension's next poll and renames it to decisions-applied-<stamp>.json.
Note the poll loop disarms after 30 idle minutes and re-arms when a page is
reported, so a queued batch can sit until the next Nexus page load.

Guards, both learned the hard way: it refuses to clobber a batch that has not
been picked up yet, and it refuses to decide a mod that was not on the page the
user actually sent for review. Titles come from page-latest.json when present,
else the Nexus API, else the id.

`--keeps-pass` is for reviewing the existing Keep list rather than a browsed
page, where the page guard can never be satisfied. It substitutes a
compare-before-write check against the extension's live state: every id must
still be a `keep` right now, so a batch cannot silently overwrite a decision the
user changed while the review was running.

`--reasoned` is for the other workflow the page guard cannot serve: the user
hands over a direct mod link or an author profile and calls skip. The page
report is built from mod tiles on a listing, so a single mod page produces no
report at all and the id can never satisfy `pages_today()`. This substitutes a
provenance check: every id must already carry a `status: skip` entry in
`skyrim-mod-assistant/records/skip-reasons.jsonl`, which is written only when
the user actually called the skip. It is accepted for `skip` alone - it proves a
skip was decided, and nothing else.

`--asked` is the Keep counterpart (user, 2026-11-29: "You're going to do keeps
as well when I ask"). Agents never Keep from their own review; they queue a Keep
only when the user asked for that mod. Every id must carry a `status: keep` entry
in `skyrim-mod-assistant/records/keep-requests.jsonl` quoting the user's words.
Ids already kept live are dropped as done. It also unskips (user, 2026-11-30:
"Allow the curator to unskip and to unexclude authors"): `unreviewed --asked`
needs a `status: unreviewed` row with his quote in the same file; ids with no
live decision are dropped as done.

Keeps carry the mod's uploader (from today's pages, else the Nexus API) so the
extension can lift that author's exclusion, as his Keep click does.

  py -3 scripts/queue-decisions.py include-author 123 SomeName --quote "his words"

`include-author` queues an owner Unexclude for each member id or username. It
goes to the separate durable author queue (author-decisions-pending.json),
merged under that queue's lock so an undelivered batch is never replaced, and
is logged to the private record. It refuses unless the relay holds Unexcludes
back from extensions too old to apply them (`author_include_protocol` 2).
The extension applies it exactly like his Include click; an author who is not
blocked is left untouched. An Unexclude covers one game: Skyrim Special Edition,
or the one named with `--game 7daystodie`.

Library use (apply-verdicts.py): `queue([(status, id), ...])` applies the same
guards to a mixed batch in one write.
"""
import datetime, io, json, os, sys, urllib.request

VALID = {'keep', 'trim', 'maybe', 'skip', 'unreviewed'}
SPOOL = os.path.join(os.environ.get('TEMP', '.'), 'nlc-relay')
PENDING = os.path.join(SPOOL, 'decisions-pending.json')
PAGE = os.path.join(SPOOL, 'page-latest.json')
AUDIT = r'C:\Users\danjo\source\repos\skyrim-mod-assistant\audit'
REASONS = os.path.join(os.path.dirname(AUDIT), 'records', 'skip-reasons.jsonl')
KEEP_REQUESTS = os.path.join(os.path.dirname(AUDIT), 'records', 'keep-requests.jsonl')
# Real author names stay out of this public repository: the log is private.
INCLUDE_RECORD = os.environ.get('NLC_INCLUDE_RECORD') or os.path.join(
    os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__)))),
    '_private', 'skyrim-mod-assistant', 'work', 'author-include-requests.jsonl')
RELAY_HEALTH = 'http://127.0.0.1:38492/health'
KEEP_STATUSES = {'keep', 'trim', 'maybe'}


def write_batch(pairs, titles, game='skyrimspecialedition', authors=None):
    authors = authors or {}
    batch = []
    for status, i in pairs:
        mod = {'game': game, 'modId': str(i), 'title': titles[i],
               'sourceUrl': f'https://www.nexusmods.com/{game}/mods/{i}'}
        if authors.get(i):
            mod['author'] = dict(authors[i])
        batch.append({'status': status, 'mod': mod})
    tmp = PENDING + '.tmp'
    with open(tmp, 'w', encoding='utf-8') as out:
        json.dump(batch, out, indent=1)
    os.replace(tmp, PENDING)
    for status, i in pairs:
        print(f'  {status} {i} {titles[i]}')
    print(f'queued {len(batch)} -> {PENDING}')
    return 0


_META = {}


def api_meta(i):
    """(title, {username, userId} or None) from one Nexus v1 call per id."""
    if i in _META:
        return _META[i]
    try:
        sys.path.insert(0, AUDIT)
        import modasset as M
        data = M.v1(f'/mods/{i}.json')
    except Exception:
        return str(i), None
    user = data.get('user') if isinstance(data.get('user'), dict) else {}
    uid = str(user.get('member_id') or '').strip()
    name = str(user.get('name') or data.get('uploaded_by') or '').strip()
    author = {'username': name, 'userId': uid} if (name or uid) else None
    _META[i] = (data.get('name') or str(i), author)
    return _META[i]


def api_title(i):
    return api_meta(i)[0]


def page_authors(game='skyrimspecialedition'):
    """{id: {username, userId}} for mods of `game` on pages reported today."""
    found = {}
    today = datetime.date.today().isoformat()
    recs = []
    log = os.path.join(SPOOL, 'pages.log.jsonl')
    if os.path.exists(log):
        for line in io.open(log, encoding='utf-8'):
            try:
                rec = json.loads(line)
            except Exception:
                continue
            if (rec.get('receivedAt') or '').startswith(today):
                recs.append(rec)
    if os.path.exists(PAGE):
        try:
            recs.append(json.load(open(PAGE, encoding='utf-8')))
        except Exception:
            pass
    for rec in recs:
        for m in rec.get('mods', []) or []:
            a = m.get('author') if isinstance(m.get('author'), dict) else {}
            name = str(a.get('username') or '').strip()
            uid = str(a.get('userId') or '').strip()
            if (m.get('game') or 'skyrimspecialedition') != game or not (name or uid):
                continue
            try:
                found[int(m['modId'])] = {'username': name, 'userId': uid}
            except (KeyError, TypeError, ValueError):
                continue
    return found


def keep_authors(pairs, game='skyrimspecialedition'):
    """Uploader for every Keep in the batch: today's pages first, else the API."""
    ids = [i for s, i in pairs if s in KEEP_STATUSES]
    if not ids:
        return {}
    known = page_authors(game)
    out = {i: known[i] for i in ids if i in known}
    if game == 'skyrimspecialedition':
        for i in ids:
            if i not in out:
                author = api_meta(i)[1]
                if author:
                    out[i] = author
    return out


def pages_today():
    """{id: title} for every page reported today plus the latest page.

    A review session pages through a catalogue, so by the time decisions are
    ready the latest page is several clicks past the mods being decided.
    """
    on_page = {}
    log = os.path.join(SPOOL, 'pages.log.jsonl')
    today = datetime.date.today().isoformat()
    if os.path.exists(log):
        for line in io.open(log, encoding='utf-8'):
            try:
                rec = json.loads(line)
            except Exception:
                continue
            if not (rec.get('receivedAt') or '').startswith(today):
                continue
            for m in rec.get('mods', []):
                on_page[int(m['modId'])] = m.get('title') or ''
    if os.path.exists(PAGE):
        for m in json.load(open(PAGE, encoding='utf-8')).get('mods', []):
            on_page.setdefault(int(m['modId']), m.get('title') or '')
    return on_page


def pages_today_game(game):
    """{id: title} for mods of one game domain on pages reported today (profile pages list every game)."""
    on_page = {}
    today = datetime.date.today().isoformat()
    log = os.path.join(SPOOL, 'pages.log.jsonl')
    recs = []
    if os.path.exists(log):
        for line in io.open(log, encoding='utf-8'):
            try:
                rec = json.loads(line)
            except Exception:
                continue
            if (rec.get('receivedAt') or '').startswith(today):
                recs.append(rec)
    if os.path.exists(PAGE):
        recs.append(json.load(open(PAGE, encoding='utf-8')))
    for rec in recs:
        for m in rec.get('mods', []):
            if (m.get('game') or 'skyrimspecialedition') == game:
                on_page.setdefault(int(m['modId']), m.get('title') or '')
    return on_page


def recorded_ids(path, status, need_quote=False):
    """{id} for every row in a provenance jsonl carrying `status` (and, if asked, a user quote)."""
    out = set()
    if not os.path.exists(path):
        return out
    for line in io.open(path, encoding='utf-8'):
        line = line.strip()
        if not line:
            continue
        try:
            rec = json.loads(line)
        except Exception:
            continue
        if rec.get('status') == status and rec.get('modId') and (not need_quote or str(rec.get('userQuote') or '').strip()):
            out.add(int(rec['modId']))
    return out


def reasoned_ids():
    """{id} for every mod with a recorded skip reason - the user's own words."""
    return recorded_ids(REASONS, 'skip')


def asked_ids(status='keep'):
    """{id} for every mod the user asked to Keep (or unskip), with his words quoted."""
    return recorded_ids(KEEP_REQUESTS, status, need_quote=True)


def queue(pairs, keeps_pass=False, reasoned=False, asked=False, game='skyrimspecialedition'):
    """Apply the guards and write one batch. pairs = [(status, id), ...]. Returns exit code."""
    pairs = [(s, int(i)) for s, i in pairs]
    if game != 'skyrimspecialedition':
        # Other-game mods (all-games profile pages): page guard only, by game domain.
        if keeps_pass or reasoned or asked:
            print('--game other than skyrimspecialedition works with the page guard only')
            return 2
        if os.path.exists(PENDING):
            print('a pending batch has not been picked up yet - not clobbering it')
            return 1
        on_page = pages_today_game(game)
        missing = [i for _, i in pairs if i not in on_page]
        if missing:
            print(f'not sent for review today as {game}: {missing}')
            return 1
        return write_batch(pairs, {i: on_page[i] for _, i in pairs}, game, keep_authors(pairs, game))
    bad = [s for s, _ in pairs if s not in VALID]
    if bad:
        print(f'invalid status: {sorted(set(bad))}')
        return 2
    if os.path.exists(PENDING):
        print('a pending batch has not been picked up yet - not clobbering it')
        return 1
    ids = [i for _, i in pairs]

    if keeps_pass:
        # Demote mods still on the Keep list, checked against live state: every
        # target must still read `keep` right now, else the whole batch is refused
        # rather than partially written (a partial write loses decisions).
        sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
        import curator_state
        live = curator_state.status_map()
        drifted = {i: live.get(i, '(no decision)') for i in ids if live.get(i) != 'keep'}
        if drifted:
            print('live state has moved on - refusing the batch:')
            for i, s in drifted.items():
                print(f'  {i} is now {s}, not keep')
            return 1
        titles = {i: api_title(i) for i in ids}
        return write_batch(pairs, titles, authors=keep_authors(pairs))

    if reasoned:
        if any(s != 'skip' for s, _ in pairs):
            print('--reasoned proves a skip was decided and nothing else; use it with skip only')
            return 2
        have = reasoned_ids()
        missing = [i for i in ids if i not in have]
        if missing:
            print('no recorded skip reason - refusing the batch:')
            for i in missing:
                print(f'  {i} has no status:skip entry in {REASONS}')
            print('record the reason first; that file is what makes a skip reversible')
            return 1
        # Already skipped is a no-op, not a failure: drop it and carry on rather
        # than refusing a batch that is partly done.
        sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
        import curator_state
        live = curator_state.status_map()
        done = [i for i in ids if live.get(i) == 'skip']
        if done:
            print(f'already skip, dropped from the batch: {done}')
            pairs = [(s, i) for s, i in pairs if i not in set(done)]
            ids = [i for _, i in pairs]
        if not pairs:
            print('nothing left to queue')
            return 0
        titles = {i: api_title(i) for i in ids}
        return write_batch(pairs, titles)

    if asked:
        if any(s not in ('keep', 'unreviewed') for s, _ in pairs):
            print('--asked proves the user asked for a Keep or an unskip and nothing else; use it with keep or unreviewed')
            return 2
        have = {s: asked_ids(s) for s in {s for s, _ in pairs}}
        missing = [(s, i) for s, i in pairs if i not in have[s]]
        if missing:
            print('no recorded owner request - refusing the batch:')
            for s, i in missing:
                print(f'  {i} has no status:{s} entry with a userQuote in {KEEP_REQUESTS}')
            return 1
        sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
        import curator_state
        live = curator_state.status_map()
        # Already in the requested state is a no-op: a Keep already live, or an
        # unskip of a mod with no decision left to clear.
        done = [i for s, i in pairs if (s == 'keep' and live.get(i) == 'keep') or (s == 'unreviewed' and i not in live)]
        if done:
            print(f'already done live, dropped from the batch: {done}')
            pairs = [(s, i) for s, i in pairs if i not in set(done)]
            ids = [i for _, i in pairs]
        if not pairs:
            print('nothing left to queue')
            return 0
        on_page = pages_today()
        titles = {i: (on_page.get(i) or api_title(i)) for i in ids}
        return write_batch(pairs, titles, authors=keep_authors(pairs))

    on_page = pages_today()
    missing = [i for i in ids if i not in on_page]
    if missing:
        print(f'not sent for review today: {missing}')
        return 1
    titles = {i: (on_page.get(i) or api_title(i)) for i in ids}
    return write_batch(pairs, titles, authors=keep_authors(pairs))


def relay_health(timeout=5):
    try:
        with urllib.request.urlopen(RELAY_HEALTH, timeout=timeout) as response:
            health = json.load(response)
    except Exception:
        return None
    return health if isinstance(health, dict) and health.get('ok') is True else None


def include_authors(tokens, quote='', spool=None, record=None, health=relay_health, game=''):
    """Queue owner Unexcludes; returns an exit code. See the module docstring."""
    sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
    import pathlib
    import author_queue
    try:
        field = author_queue.game_field(author_queue.clean_game(game))
        targets = [{**t, **field} for t in author_queue.parse_include_targets(tokens)]
    except ValueError as error:
        print(error)
        return 2
    if not targets:
        print('usage: queue-decisions.py include-author <memberId-or-username> ... [--quote "his words"]')
        return 2
    status = health()
    if not status:
        print('the relay is not answering /health - run relay-ensure.ps1 first; nothing queued')
        return 2
    if status.get('author_include_protocol') != 2:
        # An older relay hands every row to any extension, and extension 0.16.x
        # acknowledges (and so drops) rows it cannot apply.
        print('the running relay predates owner Unexcludes - restart it with relay-ensure.ps1 -Restart; nothing queued')
        return 2
    refusal = author_queue.other_games_refusal(targets, status)
    if refusal:
        print(refusal)
        return 2
    record = record or INCLUDE_RECORD
    if not os.path.isdir(os.path.dirname(record)):
        print(f'private record directory missing: {os.path.dirname(record)} - nothing queued')
        return 1
    path = pathlib.Path(spool or SPOOL) / 'author-decisions-pending.json'
    try:
        queued, already, replaced, total = author_queue.merge_includes(path, targets)
    except author_queue.QueueBusy as error:
        print(f'{error} Nothing queued.')
        return 1
    except (RuntimeError, ValueError) as error:
        print(f'author queue refused the merge: {error} Nothing queued.')
        return 1
    stamp = datetime.datetime.now(datetime.timezone.utc).isoformat()
    with open(record, 'a', encoding='utf-8') as out:
        for t in targets:
            out.write(json.dumps({'action': 'include-author', 'queuedAt': stamp, 'author': t,
                                  'userQuote': quote, 'queue': str(path),
                                  'extensionVersionSeen': status.get('extension_version')},
                                 ensure_ascii=False) + '\n')
    seen = status.get('extension_version') or 'unknown'
    print(f'{queued} Unexclude(s) queued, {already} already pending, {replaced} pending block(s) replaced; '
          f'{total} author row(s) waiting -> {path}')
    print(f'logged to {record}. Extension last seen polling: {seen} (0.17.0+ applies Unexcludes; '
          'queued is not live proof - verify the live block state).')
    return 0


def main():
    if len(sys.argv) >= 2 and sys.argv[1] == 'include-author':
        argv = sys.argv[2:]
        quote = ''
        if '--quote' in argv:
            k = argv.index('--quote')
            if k + 1 >= len(argv):
                print('--quote needs the owner\'s words')
                return 2
            quote = argv[k + 1]; del argv[k:k + 2]
        game = ''
        if '--game' in argv:
            k = argv.index('--game')
            if k + 1 >= len(argv):
                print('--game needs a Nexus game slug, such as 7daystodie')
                return 2
            game = argv[k + 1]; del argv[k:k + 2]
        return include_authors(argv, quote=quote, game=game)
    if len(sys.argv) < 3 or sys.argv[1] not in VALID:
        print(f'usage: queue-decisions.py <{"|".join(sorted(VALID))}> <modId> ...')
        print('       queue-decisions.py include-author <memberId-or-username> ... [--quote "his words"] [--game 7daystodie]')
        return 2
    argv = sys.argv[2:]
    keeps_pass = '--keeps-pass' in argv
    if keeps_pass:
        argv.remove('--keeps-pass')
    reasoned = '--reasoned' in argv
    if reasoned:
        argv.remove('--reasoned')
    asked = '--asked' in argv
    if asked:
        argv.remove('--asked')
    game = 'skyrimspecialedition'
    if '--game' in argv:
        k = argv.index('--game'); game = argv[k + 1]; del argv[k:k + 2]
    if keeps_pass + reasoned + asked > 1:
        print('--keeps-pass, --reasoned and --asked are different substitutes for the page guard; pick one')
        return 2
    status, ids = sys.argv[1], [int(x) for x in argv]
    return queue([(status, i) for i in ids], keeps_pass=keeps_pass, reasoned=reasoned, asked=asked, game=game)


if __name__ == '__main__':
    sys.exit(main())
