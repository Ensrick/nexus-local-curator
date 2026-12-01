"""Private author queue stays durable until exact browser acknowledgement."""
import hashlib,importlib.util,io,json,pathlib,sys,tempfile,unittest
SCRIPTS=pathlib.Path(__file__).resolve().parents[1]/'scripts'
sys.path.insert(0,str(SCRIPTS))
def load(name,file):
    spec=importlib.util.spec_from_file_location(name,SCRIPTS/file)
    module=importlib.util.module_from_spec(spec)
    previous=sys.argv;sys.argv=[str(SCRIPTS/file)]
    try:spec.loader.exec_module(module)
    finally:sys.argv=previous
    return module
relay=load('author_test_relay','curation-relay.py')
queue=load('author_test_queue','queue-author-decisions.py')

class Request:
    _author_client=relay.Handler._author_client
    _author_protocol=relay.Handler._author_protocol
    _note_extension=relay.Handler._note_extension
    _ack_author_queue=relay.Handler._ack_author_queue
    def __init__(self,path,body=None,origin='moz-extension://abcdef12-1234'):
        self.path=path;raw=json.dumps(body).encode() if body is not None else b''
        self.headers={'X-NLC-Author-Relay':'1','Content-Length':str(len(raw)),'Origin':origin}
        self.rfile=io.BytesIO(raw);self.response=None
    def _reply(self,code,body=b'',content_type='application/json'):
        self.response=body;return code

class AuthorRelayTests(unittest.TestCase):
    def setUp(self):
        self.temp=tempfile.TemporaryDirectory();self.root=pathlib.Path(self.temp.name)
        self.previous=relay.SPOOL,relay.AUTHOR_PENDING,relay.log
        relay.SPOOL=str(self.root);relay.AUTHOR_PENDING=str(self.root/'author-decisions-pending.json');relay.log=lambda message:None
        self.path=pathlib.Path(relay.AUTHOR_PENDING)
    def tearDown(self):
        relay.SPOOL,relay.AUTHOR_PENDING,relay.log=self.previous;self.temp.cleanup()
    def add(self,uid='123'):queue.merge(self.path,[{'userId':uid,'username':'Example'+uid}])
    def test_fetch_does_not_consume_then_exact_ack_retires_only_authors(self):
        self.add();raw=self.path.read_bytes();mods=self.root/'decisions-pending.json';mods.write_text('["unchanged"]')
        request=Request('/author-decisions')
        self.assertEqual(relay.Handler._get(request),200)
        self.assertEqual(json.loads(request.response)['batchId'],hashlib.sha256(raw).hexdigest())
        self.assertEqual(self.path.read_bytes(),raw)
        request=Request('/author-decisions/ack',{'batchId':hashlib.sha256(raw).hexdigest(),'applied':1,'protected':0})
        self.assertEqual(relay.Handler._post(request),204)
        self.assertFalse(self.path.exists());self.assertEqual(mods.read_text(),'["unchanged"]')
        self.assertEqual(len(list(self.root.glob('author-decisions-applied-*.json'))),2)
    def test_stale_ack_does_not_consume_later_merged_authors(self):
        self.add();oldhash=hashlib.sha256(self.path.read_bytes()).hexdigest();self.add('456');after=self.path.read_bytes()
        self.assertEqual(relay.Handler._post(Request('/author-decisions/ack',{'batchId':oldhash})),409)
        self.assertEqual(self.path.read_bytes(),after);self.assertEqual(len(json.loads(after)),2)
    def test_website_origin_cannot_read_or_ack_private_list(self):
        self.add();raw=self.path.read_bytes()
        self.assertEqual(relay.Handler._get(Request('/author-decisions',origin='https://example.com')),403)
        self.assertEqual(relay.Handler._post(Request('/author-decisions/ack',{'batchId':hashlib.sha256(raw).hexdigest()},origin='https://example.com')),403)
        self.assertEqual(self.path.read_bytes(),raw)
    def test_bad_input_and_duplicates_preserve_existing_queue(self):
        self.add();raw=self.path.read_bytes();self.add()
        self.assertEqual(len(json.loads(self.path.read_bytes())),1)
        with self.assertRaises(ValueError):queue.merge(self.path,[{'userId':'bad','username':'Bad'}])
        self.assertEqual(self.path.read_bytes(),raw)
    def test_cross_process_guard_refuses_a_competing_writer(self):
        self.add()
        with queue.locked(self.path):
            with self.assertRaises(RuntimeError):self.add('456')
        self.assertEqual(len(json.loads(self.path.read_bytes())),1)

if __name__=='__main__':unittest.main()
