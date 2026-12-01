"""Owner Unexcludes through the author queue, and owner-asked Keeps/unskips.

Every author and mod here is fictional.
"""
import hashlib,importlib.util,io,json,pathlib,sys,tempfile,types,unittest
SCRIPTS=pathlib.Path(__file__).resolve().parents[1]/'scripts'
sys.path.insert(0,str(SCRIPTS))
def load(name,file):
    spec=importlib.util.spec_from_file_location(name,SCRIPTS/file)
    module=importlib.util.module_from_spec(spec)
    previous=sys.argv;sys.argv=[str(SCRIPTS/file)]
    try:spec.loader.exec_module(module)
    finally:sys.argv=previous
    return module
relay=load('include_test_relay','curation-relay.py')
blocks=load('include_test_blocks','queue-author-decisions.py')
decisions=load('include_test_decisions','queue-decisions.py')
import author_queue

class Request:
    _author_client=relay.Handler._author_client
    _author_protocol=relay.Handler._author_protocol
    _note_extension=relay.Handler._note_extension
    _ack_author_queue=relay.Handler._ack_author_queue
    def __init__(self,path,body=None,protocol=None,version=None):
        self.path=path;raw=json.dumps(body).encode() if body is not None else b''
        self.headers={'X-NLC-Author-Relay':'1','Content-Length':str(len(raw)),'Origin':'moz-extension://abcdef12-1234'}
        if protocol:self.headers['X-NLC-Author-Protocol']=str(protocol)
        if version:self.headers['X-NLC-Extension-Version']=version
        self.rfile=io.BytesIO(raw);self.response=None
    def _reply(self,code,body=b'',content_type='application/json'):
        self.response=body;return code

class Base(unittest.TestCase):
    def setUp(self):
        self.temp=tempfile.TemporaryDirectory();self.root=pathlib.Path(self.temp.name)
        self.path=self.root/'author-decisions-pending.json'
    def tearDown(self):self.temp.cleanup()
    def rows(self):return json.loads(self.path.read_bytes())

class RelayProtocolTests(Base):
    def setUp(self):
        super().setUp()
        self.previous=relay.SPOOL,relay.AUTHOR_PENDING,relay.PENDING,relay.PAGE_LATEST,relay.log,dict(relay.STATS)
        relay.SPOOL=str(self.root);relay.AUTHOR_PENDING=str(self.path);relay.log=lambda message:None
        relay.PENDING=str(self.root/'decisions-pending.json');relay.PAGE_LATEST=str(self.root/'page-latest.json')
    def tearDown(self):
        relay.SPOOL,relay.AUTHOR_PENDING,relay.PENDING,relay.PAGE_LATEST,relay.log,stats=self.previous
        relay.STATS.clear();relay.STATS.update(stats);super().tearDown()
    def mixed(self):
        blocks.merge(self.path,[{'userId':'1001','username':'ExampleBlocked'}])
        author_queue.merge_includes(self.path,[{'userId':'2002','username':''}])
        return self.path.read_bytes()
    def get(self,**headers):
        request=Request('/author-decisions',**headers)
        self.assertEqual(relay.Handler._get(request),200)
        return json.loads(request.response)
    def test_old_extension_sees_only_blocks_and_its_ack_keeps_the_unexclude(self):
        raw=self.mixed()
        view=self.get()
        self.assertEqual([r['status'] for r in view['decisions']],['blocked'])
        self.assertNotEqual(view['batchId'],hashlib.sha256(raw).hexdigest())
        ack=Request('/author-decisions/ack',{'batchId':view['batchId'],'applied':1,'protected':0})
        self.assertEqual(relay.Handler._post(ack),204)
        self.assertEqual([r['status'] for r in self.rows()],['included'])
        archived=list(self.root.glob('author-decisions-applied-*.json'))
        self.assertEqual(len(archived),2)
        applied=[p for p in archived if not p.name.endswith('.ack.json')][0]
        self.assertEqual([r['author']['userId'] for r in json.loads(applied.read_bytes())],['1001'])
    def test_old_extension_gets_nothing_when_only_unexcludes_wait(self):
        author_queue.merge_includes(self.path,[{'userId':'2002','username':''}])
        self.assertEqual(self.get(),{'decisions':[]})
        self.assertTrue(self.path.exists())
    def test_protocol2_extension_receives_everything_under_the_file_hash(self):
        raw=self.mixed()
        view=self.get(protocol=2,version='0.17.0')
        self.assertEqual(view['batchId'],hashlib.sha256(raw).hexdigest())
        self.assertEqual(sorted(r['status'] for r in view['decisions']),['blocked','included'])
        self.assertEqual(relay.STATS['extension_version'],'0.17.0')
        self.assertEqual(relay.STATS['extension_author_protocol'],2)
        self.assertEqual(relay.Handler._post(Request('/author-decisions/ack',{'batchId':view['batchId']},protocol=2)),204)
        self.assertFalse(self.path.exists())
    def test_a_stale_subset_ack_cannot_retire_newer_rows(self):
        self.mixed();old=self.get()['batchId']
        blocks.merge(self.path,[{'userId':'3003','username':'LaterBlocked'}])
        after=self.path.read_bytes()
        self.assertEqual(relay.Handler._post(Request('/author-decisions/ack',{'batchId':old})),409)
        self.assertEqual(self.path.read_bytes(),after)
    def test_health_advertises_unexcludes_and_pending_counts(self):
        self.mixed()
        request=Request('/health');request.headers={}
        self.assertEqual(relay.Handler._get(request),200)
        health=json.loads(request.response)
        self.assertEqual(health['author_protocol'],1)
        self.assertEqual(health['author_include_protocol'],2)
        self.assertEqual(health['author_pending_counts'],{'blocked':1,'included':1})
    def test_bad_version_header_is_not_recorded(self):
        self.get(version='<script>')
        self.assertIsNone(relay.STATS['extension_version'])

class QueueMergeTests(Base):
    def test_unexclude_replaces_a_pending_block_for_the_same_member(self):
        blocks.merge(self.path,[{'userId':'1001','username':'ExampleAuthor'},{'userId':'2002','username':'OtherAuthor'}])
        queued,already,replaced,total=author_queue.merge_includes(self.path,[{'userId':'1001','username':''}])
        self.assertEqual((queued,already,replaced,total),(1,0,1,2))
        self.assertEqual(sorted((r['status'],r['author']['userId']) for r in self.rows()),[('blocked','2002'),('included','1001')])
    def test_unexclude_is_idempotent_and_accepts_names(self):
        author_queue.merge_includes(self.path,author_queue.parse_include_targets(['1001','ExampleAuthor']))
        raw=self.path.read_bytes()
        self.assertEqual(author_queue.merge_includes(self.path,author_queue.parse_include_targets(['1001','exampleauthor']))[:2],(0,2))
        self.assertEqual(self.path.read_bytes(),raw)
    def test_a_later_block_never_overrides_a_pending_unexclude(self):
        author_queue.merge_includes(self.path,[{'userId':'','username':'ExampleAuthor'}])
        blocks.merge(self.path,[{'userId':'1001','username':'ExampleAuthor'}])
        self.assertEqual([r['status'] for r in self.rows()],['included'])
    def test_bad_targets_preserve_the_queue(self):
        blocks.merge(self.path,[{'userId':'1001','username':'ExampleAuthor'}]);raw=self.path.read_bytes()
        for tokens in (['0'],[''],['x'*201]):
            with self.assertRaises(ValueError):author_queue.parse_include_targets(tokens)
        with self.assertRaises(ValueError):author_queue.merge_includes(self.path,[{'userId':'-5','username':''}])
        self.assertEqual(self.path.read_bytes(),raw)
    def test_competing_writer_is_refused(self):
        with author_queue.locked(self.path):
            with self.assertRaises(author_queue.QueueBusy):author_queue.merge_includes(self.path,[{'userId':'1001','username':''}])
        self.assertFalse(self.path.exists())

class IncludeCliTests(Base):
    def setUp(self):
        super().setUp();self.record=self.root/'private'/'author-include-requests.jsonl';self.record.parent.mkdir()
    def run_cli(self,tokens,health):
        out=io.StringIO();previous=sys.stdout;sys.stdout=out
        try:code=decisions.include_authors(tokens,quote='fictional owner words',spool=str(self.root),record=str(self.record),health=lambda:health)
        finally:sys.stdout=previous
        return code,out.getvalue()
    def test_refuses_without_a_relay_that_holds_unexcludes_back(self):
        for health in (None,{'ok':True,'author_protocol':1}):
            code,text=self.run_cli(['1001'],health)
            self.assertEqual(code,2,text)
        self.assertFalse(self.path.exists());self.assertFalse(self.record.exists())
    def test_queues_merges_and_logs_privately(self):
        blocks.merge(self.path,[{'userId':'2002','username':'OtherAuthor'}])
        code,text=self.run_cli(['1001','ExampleAuthor'],{'ok':True,'author_include_protocol':2,'extension_version':'0.17.0'})
        self.assertEqual(code,0,text)
        self.assertEqual(sorted(r['status'] for r in self.rows()),['blocked','included','included'])
        log=[json.loads(line) for line in self.record.read_text(encoding='utf-8').splitlines()]
        self.assertEqual([entry['author'] for entry in log],[{'userId':'1001','username':''},{'userId':'','username':'ExampleAuthor'}])
        self.assertEqual(log[0]['userQuote'],'fictional owner words')
        self.assertEqual(log[0]['action'],'include-author')
    def test_missing_private_record_directory_queues_nothing(self):
        out=io.StringIO();previous=sys.stdout;sys.stdout=out
        try:code=decisions.include_authors(['1001'],spool=str(self.root),record=str(self.root/'absent'/'log.jsonl'),
                                           health=lambda:{'ok':True,'author_include_protocol':2})
        finally:sys.stdout=previous
        self.assertEqual(code,1,out.getvalue())
        self.assertFalse(self.path.exists())

class AskedDecisionTests(Base):
    """`--asked` Keeps carry their uploader; `unreviewed --asked` unskips."""
    def setUp(self):
        super().setUp()
        self.saved={k:getattr(decisions,k) for k in ('PENDING','SPOOL','PAGE','KEEP_REQUESTS','api_meta')}
        decisions.PENDING=str(self.root/'decisions-pending.json');decisions.SPOOL=str(self.root)
        decisions.PAGE=str(self.root/'page-latest.json');decisions.KEEP_REQUESTS=str(self.root/'keep-requests.jsonl')
        decisions.api_meta=lambda i:(f'Mod {i}',{'username':'ApiUploader','userId':'4004'})
        self.live={}
        self.saved_state=sys.modules.get('curator_state')
        sys.modules['curator_state']=types.SimpleNamespace(status_map=lambda game='skyrimspecialedition':dict(self.live))
    def tearDown(self):
        for k,v in self.saved.items():setattr(decisions,k,v)
        if self.saved_state is None:sys.modules.pop('curator_state',None)
        else:sys.modules['curator_state']=self.saved_state
        super().tearDown()
    def request(self,*rows):
        with open(decisions.KEEP_REQUESTS,'a',encoding='utf-8') as f:
            for status,mod in rows:f.write(json.dumps({'modId':mod,'status':status,'userQuote':'fictional owner words'})+'\n')
    def queue(self,pairs):
        out=io.StringIO();previous=sys.stdout;sys.stdout=out
        try:code=decisions.queue(pairs,asked=True)
        finally:sys.stdout=previous
        return code,out.getvalue()
    def batch(self):return json.loads(pathlib.Path(decisions.PENDING).read_text(encoding='utf-8'))
    def test_asked_keep_carries_the_page_uploader_else_the_api_uploader(self):
        pathlib.Path(decisions.PAGE).write_text(json.dumps({'mods':[{'game':'skyrimspecialedition','modId':'42','title':'Page Mod','author':{'username':'PageUploader','userId':'1001'}}]}),encoding='utf-8')
        self.request(('keep',42),('keep',43));self.live={42:'skip'}
        code,text=self.queue([('keep',42),('keep',43)])
        self.assertEqual(code,0,text)
        authors={row['mod']['modId']:row['mod'].get('author') for row in self.batch()}
        self.assertEqual(authors,{'42':{'username':'PageUploader','userId':'1001'},'43':{'username':'ApiUploader','userId':'4004'}})
    def test_asked_unskip_needs_his_words_and_drops_mods_with_nothing_to_clear(self):
        self.live={42:'skip'}
        code,text=self.queue([('unreviewed',42)])
        self.assertEqual(code,1,text);self.assertFalse(pathlib.Path(decisions.PENDING).exists())
        self.request(('unreviewed',42),('unreviewed',44))
        code,text=self.queue([('unreviewed',42),('unreviewed',44)])
        self.assertEqual(code,0,text)
        self.assertEqual([(r['status'],r['mod']['modId'],'author' in r['mod']) for r in self.batch()],[('unreviewed','42',False)])
    def test_asked_still_refuses_skips_and_a_pending_batch(self):
        self.request(('keep',42))
        self.assertEqual(self.queue([('skip',42)])[0],2)
        pathlib.Path(decisions.PENDING).write_text('[]',encoding='utf-8')
        self.assertEqual(self.queue([('keep',42)])[0],1)
        self.assertEqual(pathlib.Path(decisions.PENDING).read_text(encoding='utf-8'),'[]')

if __name__=='__main__':unittest.main()
