"""Real loopback requests, isolated SQLite storage, synthetic rows only."""
from contract import (lab, running, request, seed, SUMMARY, VERSION, PLUGINS, ITEMS, V2, V3, BATCH)
from pathlib import Path
from urllib.parse import urlencode
import json
import sqlite3
import sys
import tempfile


def run(binary, root):
    data = seed(binary,root)
    assert lab(binary,root,'import '+json.dumps(data),False) == 1
    ambiguous=dict(data,generation=99,documents=[dict(id="same",kind=k,title="X",revision=1) for k in ("template","profile")])
    assert lab(binary,root,"import "+json.dumps(ambiguous),False)==2
    print("PASS ambiguous document key refused")
    print('PASS migration twice, initial import, duplicate transaction fails')
    with running(binary,root) as (port,*_):
        def get(path, expected=200, body=None):
            status, result = request(port,path,body)
            assert status == expected,(path,status,result)
            return result

        assert get(PLUGINS+'?generation=1')['generation'] == 1
        get(PLUGINS+'?generation=99',404)
        get(PLUGINS+'?generation=0',400)
        get(PLUGINS+'/absent',404)
        assert get(SUMMARY+'?q=sample&target=linux')['items'][0]['id']=='sample.demo'
        assert get(SUMMARY+'?q=unmatched')['items']==[]
        assert get(ITEMS+'/resolve',body=BATCH)['missing']==[BATCH['items'][1]]
        for query in ['kind=other','limit=0','limit=51','q=a&q=b','target=','cursor=...','extra=1']:
            assert get(ITEMS+'?'+query,400)['code']=='invalidRequest'
        for refs in [[],BATCH['items']*17]:
            assert get(ITEMS+'/resolve',400,{'items':refs})['code']=='invalidRequest'
        get('/health/ready',503)
        for path in ['/api/v3/packages','/api/v2/library/documents','/api/v1/native/sync/head']:
            get(path,404)
        for path in [PLUGINS,V2+'documents/abc/fork',V3+'overlays/abc/fork','/api/auth/sign-in/email']:
            assert request(port,path,{})[0] in (404,405)
        print('PASS generation filter, lookup, batch, invalid requests, absent private routes')

    # Force a uniqueness failure AFTER inserting the generation and a plugin.
    # The earlier statements must disappear when sql.tx_write rolls back.
    with sqlite3.connect(root/"remake-lab.sqlite") as db:
        db.execute("insert into lab_documents values (77,?,?,?)", ("template","clash","{}"))
    collision=dict(data,generation=77,documents=[dict(id="clash",kind="template",title="X",revision=1)])
    assert lab(binary,root,"import "+json.dumps(collision),False)==1
    with sqlite3.connect(root/"remake-lab.sqlite") as db:
        assert db.execute("select g from lab_generations").fetchall()==[(1,)]
        assert db.execute("select g from lab_plugins where g=77").fetchall()==[]
        assert db.execute("select g from lab_active").fetchall()==[(1,)]
        db.execute("delete from lab_documents where g=77")
    print("PASS mid-transaction constraint failure rolled back generation and plugin")
    data['generation']=2
    data['documents']=[dict(id=str(i),kind=k,title='lab '+title,revision=1)
                        for i,(k,title) in enumerate([('template','alpha gift rule'),
                         ('template','beta gift rule'),('profile','gamma profile'),('overlay','gift')])]
    data['documents'][-1]['behavior']='gift-combo'
    data['plugins'] += [dict(id=f'z.p{i:02}',publisher='sample',manifest=dict(name=''),
                             versions=[dict(version='1.0.0',target='any',size=1)]) for i in range(50)]
    data['plugins'][0]['versions'] += [dict(version=f'0.1.{i}',target='linux',size=3) for i in range(45)]
    lab(binary,root,'import '+json.dumps(data))
    with running(binary,root) as (port,*_):
        assert get(PLUGINS+'?generation=1')['nextCursor'] is None
        assert get(PLUGINS)['generation']==2
        for endpoint in [PLUGINS,SUMMARY,VERSION]:
            page=get(endpoint)
            assert len(page['items'])==50 and page['nextCursor']
            param = 'after' if endpoint==PLUGINS else 'cursor'
            query=urlencode({param:page['nextCursor'],'generation':2})
            end=get(endpoint+'?'+query)
            assert len(end['items'])==1 and end['nextCursor'] is None
            assert end['items'][0] not in page['items']
            if param=='cursor':
                get(endpoint+'?'+query+'&target=linux',400)
        print('PASS restart, previous generation, 51 rows on each v2 traversal, filter binding')
        search=ITEMS+'?kind=template&q=lab&limit=1'
        first=get(search)
        cursor=first['nextCursor']
        second=get(search+'&cursor='+cursor)
        assert [page['items'][0]['identity']['id'] for page in (first,second)]==['0','1']
        assert second['nextCursor'] is None
        assert get(ITEMS+'?kind=template&q=beta&limit=1&cursor='+cursor,400)['code']=='invalidRequest'
        assert len(get(ITEMS+'?kind=profile&q=lab')['items'])==1
        for prefix,key,kind in [(V2+'documents','0','template'),(V3+'overlays','3','gift')]:
            assert get(prefix)['items'][0]['kind']==kind
            assert get(prefix+'/'+key)==get(prefix+'/'+key+'/versions/1')
            get(prefix+'/'+key+'/versions/2',404)
        print('PASS v3 query-bound pages, document and overlay display revisions')
    data['generation']=3
    lab(binary,root,'import '+json.dumps(data))
    with running(binary,root) as (port,*_):
        assert get(search+'&cursor='+cursor,410)['code']=='expired'
    with sqlite3.connect(root/'remake-lab.sqlite') as db:
        assert db.execute('pragma integrity_check').fetchall()==[('ok',)]
        assert db.execute('select count(*) from lab_generations').fetchone()==(3,)
        assert db.execute('select g from lab_active').fetchall()==[(3,)]
    print('PASS expired cursor, SQLite integrity and active generation via independent reader')


if __name__=='__main__':
    with tempfile.TemporaryDirectory() as tmp:
        run(Path(sys.argv[1]).resolve(),Path(tmp))
