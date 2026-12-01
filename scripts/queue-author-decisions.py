"""Merge explicitly approved author Excludes into the live extension's durable queue.

Input JSON: {authors:[{username,userId}]} or an array. No reason text is sent
to Firefox; preserve the per-author reasons in the private build records.
Requires extension0.16.1+, relay author_protocol1. GET is non-consuming; only
the extension's successful storage write acknowledges the exact queued batch.
"""
import argparse,datetime,json,os,pathlib
from author_queue import locked

def merge(path,authors):
    with locked(path):return _merge(path,authors)

def _merge(path,authors):
    before=path.read_bytes() if path.exists() else None
    rows=json.loads(before or b'[]')
    if not isinstance(rows,list):raise ValueError('Author queue must be an array.')
    keys={str(r['author']['userId']) for r in rows}
    if len(keys)!=len(rows):raise ValueError('Duplicate existing author decisions; inspect first.')
    stamp=datetime.datetime.now(datetime.timezone.utc).isoformat()
    for author in authors:
        uid=str(author.get('userId') or '').strip();name=str(author.get('username') or '').strip()
        if not uid.isascii() or not uid.isdigit() or int(uid)<=0 or not name or len(name)>200:
            raise ValueError('Each approved author needs a positive numeric userId and username.')
        if uid in keys:continue
        rows.append({'kind':'author','status':'blocked','queuedAt':stamp,'author':{'username':name,'userId':uid}})
        keys.add(uid)
    encoded=(json.dumps(rows,ensure_ascii=True,indent=1)+'\n').encode('utf-8')
    if (path.read_bytes() if path.exists() else None)!=before:raise RuntimeError('Queue changed; retry fresh merge.')
    path.parent.mkdir(parents=True,exist_ok=True)
    tmp=path.with_name(path.name+'.author-queue.tmp');tmp.write_bytes(encoded)
    if (path.read_bytes() if path.exists() else None)!=before:raise RuntimeError('Queue changed; retry fresh merge.')
    os.replace(tmp,path)
    return len(rows)

if __name__=='__main__':
    parser=argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--approved-input',required=True,type=pathlib.Path)
    parser.add_argument('--spool',type=pathlib.Path,default=pathlib.Path(os.environ['TEMP'])/'nlc-relay')
    args=parser.parse_args()
    data=json.loads(args.approved_input.read_text(encoding='utf-8'))
    authors=data.get('authors') if isinstance(data,dict) else data
    if not isinstance(authors,list):raise SystemExit('Expected an approved authors array.')
    total=merge(args.spool/'author-decisions-pending.json',authors)
    print(f'{total} author exclusions queued. Extension0.16.1+ applies on Nexus refresh; queued is not live proof.')
