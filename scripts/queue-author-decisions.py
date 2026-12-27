"""Merge explicitly approved author Excludes into the live extension's durable queue.

Input JSON: {authors:[{username,userId}]} or an array. Each author is excluded
in Skyrim Special Edition unless the entry (or --game) names another Nexus game,
such as 7daystodie; other games need extension0.18.0+. No reason text is sent
to Firefox; preserve the per-author reasons in the private build records.
Requires extension0.16.1+, relay author_protocol1. GET is non-consuming; only
the extension's successful storage write acknowledges the exact queued batch.
"""
import argparse,datetime,json,os,pathlib
from author_queue import clean_game,game_field,locked,other_games_refusal,read_rows,replace_rows,row_author,row_game,same_author

def merge(path,authors):
    with locked(path):return _merge(path,authors)

def _merge(path,authors):
    before,rows=read_rows(path)
    stamp=datetime.datetime.now(datetime.timezone.utc).isoformat()
    for author in authors:
        uid=str(author.get('userId') or '').strip();name=str(author.get('username') or '').strip()
        if not uid.isascii() or not uid.isdigit() or int(uid)<=0 or not name or len(name)>200:
            raise ValueError('Each approved author needs a positive numeric userId and username.')
        game=clean_game(author.get('game'))
        # Any pending row for this member wins, and so does a pending owner
        # Unexclude queued by name: never turn his Unexclude back into a block.
        # Another game's row for the same member is a separate decision.
        if any((row_author(r)[0]==uid and row_game(r)==game) or (r.get('status')=='included' and same_author(r,'',name,game)) for r in rows):continue
        rows.append({'kind':'author','status':'blocked','queuedAt':stamp,'author':{'username':name,'userId':uid,**game_field(game)}})
    replace_rows(path,before,rows)
    return len(rows)

if __name__=='__main__':
    parser=argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--approved-input',required=True,type=pathlib.Path)
    parser.add_argument('--game',default='',help='Nexus game slug for entries that do not name one (default skyrimspecialedition).')
    parser.add_argument('--spool',type=pathlib.Path,default=pathlib.Path(os.environ['TEMP'])/'nlc-relay')
    args=parser.parse_args()
    data=json.loads(args.approved_input.read_text(encoding='utf-8'))
    authors=data.get('authors') if isinstance(data,dict) else data
    if not isinstance(authors,list):raise SystemExit('Expected an approved authors array.')
    if args.game:authors=[{**a,'game':a.get('game') or args.game} for a in authors]
    refusal=other_games_refusal(authors)
    if refusal:raise SystemExit(refusal)
    total=merge(args.spool/'author-decisions-pending.json',authors)
    print(f'{total} author exclusions queued. Extension0.16.1+ applies on Nexus refresh; queued is not live proof.')
