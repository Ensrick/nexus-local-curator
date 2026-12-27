"""Cross-process, automatically released lock for an author queue/ack transaction.

Also the shared row helpers for `author-decisions-pending.json`: `blocked`
rows (queue-author-decisions.py) and `included` rows, the owner's Unexclude
(queue-decisions.py include-author). Writers merge under the lock and never
replace an undelivered batch wholesale.

An exclusion belongs to one game. `author.game` names it; rows without one are
Skyrim Special Edition, so the same author can wait once per game.
"""
import contextlib,datetime,json,os,pathlib,re,urllib.request

DEFAULT_GAME='skyrimspecialedition'
GAME_PROTOCOL=3
RELAY_HEALTH='http://127.0.0.1:38492/health'

class QueueBusy(RuntimeError):
    pass

@contextlib.contextmanager
def locked(path):
    lock=pathlib.Path(str(path)+'.lock');lock.parent.mkdir(parents=True,exist_ok=True)
    with lock.open('a+b') as handle:
        handle.seek(0,2)
        if handle.tell()==0:handle.write(b'\0');handle.flush()
        handle.seek(0)
        try:
            try:
                import msvcrt
            except ImportError:
                msvcrt=None
            if msvcrt:msvcrt.locking(handle.fileno(),msvcrt.LK_NBLCK,1)
            else:
                import fcntl
                fcntl.flock(handle.fileno(),fcntl.LOCK_EX|fcntl.LOCK_NB)
        except OSError as error:
            raise QueueBusy('Author queue is busy; retry without replacing its contents.') from error
        try:yield
        finally:
            handle.seek(0)
            if msvcrt:msvcrt.locking(handle.fileno(),msvcrt.LK_UNLCK,1)
            else:fcntl.flock(handle.fileno(),fcntl.LOCK_UN)

def encode(rows):
    """Byte-exact encoding; curation-relay.py hashes the same bytes."""
    return (json.dumps(rows,ensure_ascii=True,indent=1)+'\n').encode('utf-8')

def row_author(row):
    author=row.get('author') if isinstance(row,dict) else None
    author=author if isinstance(author,dict) else {}
    return str(author.get('userId') or '').strip(),str(author.get('username') or '').strip()

def clean_game(value):
    """The Nexus game slug, e.g. `7daystodie`; empty means Skyrim SE."""
    game=str(value or '').strip().lower() or DEFAULT_GAME
    if not re.fullmatch('[a-z0-9-]+',game):raise ValueError(f'Bad game {value!r}: use the name in the Nexus address, such as 7daystodie.')
    return game

def row_game(row):
    author=row.get('author') if isinstance(row,dict) else None
    return str((author if isinstance(author,dict) else {}).get('game') or '').strip().lower() or DEFAULT_GAME

def game_field(game):
    """Skyrim SE rows stay byte-identical to the format older tools expect."""
    return {} if game==DEFAULT_GAME else {'game':game}

def row_key(row):
    uid,name=row_author(row);game=row_game(row)
    return ('' if game==DEFAULT_GAME else game+'|')+('id:'+uid if uid else 'name:'+name.lower())

def same_author(row,uid,name,game=DEFAULT_GAME):
    rid,rname=row_author(row)
    return row_game(row)==game and bool((uid and rid==uid) or (name and rname.lower()==name.lower()))

def other_games_refusal(authors,health=None):
    """Why rows for another game cannot be queued now, or '' when they can.

    Extensions before protocol 3 ignore the game and would exclude the author
    in Skyrim SE as well, so nothing is queued until a newer one is polling.
    """
    if all(clean_game(a.get('game'))==DEFAULT_GAME for a in authors):return ''
    if health is None:
        try:
            with urllib.request.urlopen(RELAY_HEALTH,timeout=5) as response:health=json.load(response)
        except (OSError,ValueError):return 'The relay is not answering /health; run relay-ensure.ps1 first. Nothing queued.'
    if int(health.get('extension_author_protocol') or 0)>=GAME_PROTOCOL:return ''
    return 'The installed extension does not separate authors by game (needs 0.18.0+). Nothing queued.'

def read_rows(path):
    before=path.read_bytes() if path.exists() else None
    rows=json.loads(before or b'[]')
    if not isinstance(rows,list):raise ValueError('Author queue must be an array.')
    keys=[row_key(r) for r in rows]
    if len(set(keys))!=len(keys):raise ValueError('Duplicate existing author decisions; inspect first.')
    return before,rows

def replace_rows(path,before,rows):
    """Compare-before-write: refuse if anyone changed the queue meanwhile."""
    encoded=encode(rows)
    if (path.read_bytes() if path.exists() else None)!=before:raise RuntimeError('Queue changed; retry fresh merge.')
    path.parent.mkdir(parents=True,exist_ok=True)
    tmp=path.with_name(path.name+'.author-queue.tmp');tmp.write_bytes(encoded)
    if (path.read_bytes() if path.exists() else None)!=before:
        tmp.unlink(missing_ok=True);raise RuntimeError('Queue changed; retry fresh merge.')
    os.replace(tmp,path)

def parse_include_targets(tokens):
    """`123` is a member id, anything else a username. Returns [{userId, username}]."""
    targets=[]
    for token in tokens:
        value=str(token or '').strip()
        if not value or len(value)>200:raise ValueError(f'Bad author {token!r}: give a member id or a username.')
        if value.isascii() and value.isdigit():
            if int(value)<=0:raise ValueError(f'Bad member id {value!r}.')
            targets.append({'userId':str(int(value)),'username':''})
        else:
            targets.append({'userId':'','username':value})
    return targets

def merge_includes(path,authors):
    """Queue owner Unexcludes. A pending block for the same author is replaced
    (the newer decision wins); an Unexclude already pending is kept as is.
    Returns (queued, already_pending, replaced_blocks, total_rows)."""
    with locked(path):
        before,rows=read_rows(path)
        stamp=datetime.datetime.now(datetime.timezone.utc).isoformat()
        queued=already=replaced=0
        for author in authors:
            uid=str(author.get('userId') or '').strip();name=str(author.get('username') or '').strip()
            game=clean_game(author.get('game'))
            if uid and (not uid.isascii() or not uid.isdigit() or int(uid)<=0):raise ValueError('Member ids must be positive integers.')
            if not uid and not name:raise ValueError('Each author needs a member id or a username.')
            if len(name)>200:raise ValueError('Username too long.')
            if any(r.get('status')=='included' and same_author(r,uid,name,game) for r in rows):
                already+=1;continue
            kept=[r for r in rows if not (r.get('status')=='blocked' and same_author(r,uid,name,game))]
            replaced+=len(rows)-len(kept);rows=kept
            rows.append({'kind':'author','status':'included','queuedAt':stamp,'author':{'username':name,'userId':uid,**game_field(game)}})
            queued+=1
        if queued or replaced:replace_rows(path,before,rows)
        return queued,already,replaced,len(rows)
