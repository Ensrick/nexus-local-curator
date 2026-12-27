"""Author exclusions wait, and are undone, separately for each game.

Every author here is fictional.
"""
import importlib.util,json,pathlib,sys,tempfile,unittest
SCRIPTS=pathlib.Path(__file__).resolve().parents[1]/'scripts'
sys.path.insert(0,str(SCRIPTS))
import author_queue
def load(name,file):
    spec=importlib.util.spec_from_file_location(name,SCRIPTS/file)
    module=importlib.util.module_from_spec(spec);spec.loader.exec_module(module);return module
blocks=load('games_test_blocks','queue-author-decisions.py')
decisions=load('games_test_decisions','queue-decisions.py')
SDTD='7daystodie'
OLD={'ok':True,'author_include_protocol':2,'extension_author_protocol':2,'extension_version':'0.17.1'}
NEW={**OLD,'extension_author_protocol':3,'extension_version':'0.18.0'}

class AuthorGameTests(unittest.TestCase):
    def setUp(self):
        self.temp=tempfile.TemporaryDirectory();self.root=pathlib.Path(self.temp.name)
        self.path=self.root/'author-decisions-pending.json'
    def tearDown(self):self.temp.cleanup()
    def rows(self):return [(r['status'],r['author']['userId'],r['author'].get('game')) for r in json.loads(self.path.read_bytes())]
    def test_the_same_author_waits_once_per_game(self):
        author={'userId':'1001','username':'Example'}
        blocks.merge(self.path,[author,{**author,'game':SDTD},{**author,'game':'SkyrimSpecialEdition'},{**author,'game':SDTD}])
        self.assertEqual(self.rows(),[('blocked','1001',None),('blocked','1001',SDTD)])
    def test_unexclude_replaces_only_its_own_game(self):
        author={'userId':'1001','username':'Example'}
        blocks.merge(self.path,[author,{**author,'game':SDTD}])
        author_queue.merge_includes(self.path,[{'userId':'1001','username':'','game':SDTD}])
        self.assertEqual(self.rows(),[('blocked','1001',None),('included','1001',SDTD)])
        blocks.merge(self.path,[{**author,'game':SDTD}])
        self.assertEqual(len(self.rows()),2)
    def test_bad_game_changes_nothing(self):
        with self.assertRaises(ValueError):blocks.merge(self.path,[{'userId':'1001','username':'Example','game':'../x'}])
        self.assertFalse(self.path.exists())
    def test_an_older_extension_never_receives_another_games_author(self):
        rows=[{'userId':'1001','username':'Example','game':SDTD}]
        self.assertIn('0.18.0',author_queue.other_games_refusal(rows,OLD))
        self.assertIn('0.18.0',author_queue.other_games_refusal(rows,{'ok':True}))
        self.assertEqual(author_queue.other_games_refusal(rows,NEW),'')
        self.assertEqual(author_queue.other_games_refusal([{'userId':'1001','username':'Example'}],OLD),'')
    def test_include_author_takes_a_game(self):
        record=self.root/'record.jsonl'
        run=lambda health,game:decisions.include_authors(['1001'],spool=self.root,record=str(record),health=lambda:health,game=game)
        self.assertEqual(run(OLD,SDTD),2);self.assertFalse(self.path.exists())
        self.assertEqual(run(NEW,SDTD),0);self.assertEqual(run(OLD,''),0)
        self.assertEqual(self.rows(),[('included','1001',SDTD),('included','1001',None)])

if __name__=='__main__':unittest.main()
