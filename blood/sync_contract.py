"""Process restart, integrity and independent reads for the private local repository."""
import json
from pathlib import Path
import sqlite3
import subprocess
import sys
import tempfile

binary=Path(sys.argv[1]).resolve()
with tempfile.TemporaryDirectory() as d:
    def run(op,legacy=False,**args):
        cmd='sync '+json.dumps(dict(op=op,legacy=legacy,**args))
        p=subprocess.run([binary],input=cmd,capture_output=True,text=True,env={},cwd=d,check=True,timeout=10)
        return json.loads(p.stdout)

    assert run('advance',requireEpoch=True)==1
    a=dict(collection='preferences',key='desktop',value=dict(schemaVersion=1,theme='dark'))
    assert run('put',**a)==dict(error='preconditionRequired')
    assert run('put',epoch=0,**a)==dict(error='preconditionFailed')
    assert run('put',epoch=1,**a)['outcome']=='created'
    assert run('put',epoch=1,expected=1,**a)['outcome']=='unchanged'
    assert run('head')==1 and run('head',True)==0
    print('PASS required epoch, stale epoch, no-op cursor and independent v1 head')
    for key in ['z','y','x']:
        assert run('put',collection='variables',key=key,epoch=1,
                   value=dict(schemaVersion=1,name=key,type='number',value=1))['outcome']=='created'
    assert run('list',collection='variables',limit=2)['nextAfter']=='y'
    assert [r['key'] for r in run('list',collection='variables',after='y')['records']]==['z']
    assert run('changes',cursor=1,limit=2)['hasMore']
    assert run('changes',cursor=3,limit=2)['cursor']==4
    print('PASS keyset continuation, feed limit and restart')
    with sqlite3.connect(Path(d)/'remake-lab.sqlite') as db:
        db.execute("INSERT INTO cloud_workspace_cursors(user_id,cursor) VALUES('second',1)")
        db.execute("INSERT INTO cloud_workspace_records VALUES('second','variables','z',1,NULL,1)")
        db.execute("INSERT INTO cloud_workspace_changes VALUES('lab',5,'variables','z',NULL,1)")
    result=subprocess.run([binary],input='sync '+json.dumps(dict(op='delete',legacy=False,collection='variables',
                          key='z',expected=2,epoch=1)),capture_output=True,text=True,env={},cwd=d)
    assert result.returncode==1
    assert run('head')==4
    rows=run('snapshot')['records']
    assert len(rows)==4 and all(not r['deleted'] for r in rows)
    with sqlite3.connect(Path(d)/'remake-lab.sqlite') as db:
        assert db.execute('pragma integrity_check').fetchone()==('ok',)
        assert db.execute("SELECT revision,deleted FROM cloud_workspace_records WHERE key='z' AND user_id='lab'").fetchone()==(2,0)
    print('PASS second partition excluded and conflicted change insert rolled back prior record and cursor')
