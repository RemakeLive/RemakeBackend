"""Same nonempty document fixtures, real SQLite and complete parsed response comparison."""
from contract import BINARY, request, ITEMS
from pathlib import Path
from tempfile import TemporaryDirectory
import json, os, secrets, socket, sqlite3, subprocess, sys, time

IDS=[f'47eb0000-0000-4000-8000-{i:012}' for i in range(1,5)]


def run(binary,rust,samples=None):
    with TemporaryDirectory() as tmp:
        root=Path(tmp)
        db=root/('original.db' if rust else 'remake-lab.sqlite')
        env={}
        port=18967
        if rust:
            db.touch()
            with socket.socket() as s:
                s.bind(('127.0.0.1',0))
                port=s.getsockname()[1]
            env=dict(PATH=os.environ['PATH'],DATABASE_URL=f'sqlite:{db}',
                     APP_ORIGIN='http://localhost:3000',BIND_ADDR=f'127.0.0.1:{port}',AUTH_SECRET=secrets.token_hex(32))
        subprocess.run([binary,'migrate'],env=env,cwd=root,check=True,stdout=subprocess.DEVNULL)
        with sqlite3.connect(db) as cn:
            for idx,title in enumerate(['lab alpha gift rule','lab beta gift rule','lab gamma profile','lab draft rule']):
                uid=IDS[idx]
                status='draft' if idx==3 else 'published'
                now='2026-01-01T00:00:00.000000Z'
                cn.execute("""INSERT INTO cloud_library_documents(id,owner_user_id,kind,slug,revision,published_revision,created_at)
                    VALUES(?,'owner',?,?,1,?,?)""",(uid,'profile' if idx==2 else 'template','s'+uid.replace('-',''),None if idx==3 else 1,now))
                cn.execute("""INSERT INTO cloud_library_versions(document_id,revision,title,document,sha256,status,created_at)
                    VALUES(?,1,?,?,?,?,?)""",(uid,title,json.dumps({'title':title,'description':'About '+title}), 'a'*64,status,now))
        started=time.perf_counter()
        p=subprocess.Popen([binary] if rust else [binary,'serve'],cwd=root,env=env,stdout=subprocess.DEVNULL)
        answers=[]
        try:
            for _ in range(500):
                assert p.poll() is None
                try:
                    if request(port,'/health/live')[0]==200:
                        break
                except ConnectionRefusedError:
                    time.sleep(.001)
            else:
                raise TimeoutError("liveness")
            live=time.perf_counter()
            workload=[]
            def get(path,status=200,body=None):
                code,value=request(port,path,body)
                if code==200:
                    workload.append((path,body,value))
                assert code==status,(path,code,value)
                # Omit run-dependent request IDs from error comparisons.
                answers.append((path,code,value if code==200 else value['code']))
                return value
            search=ITEMS+'?kind=template&q=lab&limit=1'
            first=get(search)
            first_ready=time.perf_counter()
            cursor=first['nextCursor']
            second=get(search+'&cursor='+cursor)
            assert second['nextCursor'] is None
            assert [i['identity']['id'] for page in [first,second] for i in page['items']]==IDS[:2]
            assert get(ITEMS+'?kind=template&q=beta&limit=1&cursor='+cursor,400)['code']=='invalidRequest'
            profiles=get(ITEMS+'?kind=profile&q=lab')['items']
            assert len(profiles)==1 and profiles[0]['identity']['id']==IDS[2]
            assert profiles[0]['presentation']['summary']=='About lab gamma profile'
            get(ITEMS+'?bogus=1',400)
            get(ITEMS+'/template/'+IDS[0])
            get(ITEMS+'/template/'+IDS[3],404)
            get(ITEMS+'?kind=template&q=About')
            get(ITEMS+'?limit=2')
            result=get(ITEMS+'/resolve',body={'items':[dict(kind='template',id=IDS[k]) for k in [1,3,1]]})
            assert len(result['items'])==2 and result['missing'][0]['id']==IDS[3]
            if samples is not None:
                t=time.perf_counter()
                for _ in range(10):
                    for path,body,value in workload:
                        assert request(port,path,body)==(200,value)
                samples.extend([live-started,first_ready-started,len(workload)*10,time.perf_counter()-t])
            return answers
        finally:
            p.terminate()
            p.wait(timeout=5)


if __name__=='__main__':
    original=run(BINARY,True)
    native=run(Path(sys.argv[1]).resolve(),False)
    for a,b in zip(original,native,strict=True):
        assert a==b,(a,b)
    print('PASS',len(native),'matched public document responses including draft isolation')
    Path('results/documents.json').write_text(json.dumps(native,indent=2)+'\n')
