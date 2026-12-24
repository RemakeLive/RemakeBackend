"""Exercise public binary entry points in a new working directory."""
import json
from pathlib import Path
import sqlite3
import subprocess
import sys
import tempfile

binary = Path(sys.argv[1]).resolve()
with tempfile.TemporaryDirectory() as root:
    def call(payload, *args):
        proc = subprocess.run([binary,*args],cwd=root,input=payload,capture_output=True,check=True)
        return json.loads(proc.stdout)

    def request(prefix='',**args):
        return call((prefix + json.dumps(args)).encode())

    assert call(b'GIF89a...', 'inspect') == {'error':'unsupportedFormat'}
    assert call(bytes.fromhex('89504e470d0a1a0a0000000d494844520000004000000020080600000000000000'),'inspect') == dict(width=64,height=32,mime='image/png')
    assert request(op="publisherQuery",text='approved',limit=100)==100
    assert request(op="pageQuery",text='limit=5&cursor=abc')['cursor']=='abc'
    assert request(op="libraryPaths")['key']=='library'
    assert request(op="retryAfter",values=["60"])==60
    assert request(op="namespace",text="example-plugin") is True
    assert request(op="commandId",text="cmd-000001") is True
    assert request(op="releaseQuery",limit=100)==100
    assert request(op="widget",values=[dict(title='Test',behavior=dict(type='chat-list',limit=5),template='<template></template>')])==dict(error='compilerUnavailable')
    print("PASS raw image bytes, publisher and page query, library paths and uncompiled widget")
    hdr=dict(ifMatch=[],ifNoneMatch=['*'],writeEpoch=['0'])
    args=dict(op='put',legacy=False,collection='preferences',key='desktop',value=dict(schemaVersion=1,theme='dark'),headers=hdr)
    assert request('sync ',**args)['outcome']=='created'
    hdr.update(ifMatch=['"01"'],ifNoneMatch=[])
    assert request('sync ',**args)['status']==400
    hdr.update(ifMatch=['"1"'])
    args['value']['theme']='light'
    assert request('sync ',**args)['outcome']=='updated'
    print('PASS create-only, invalid condition, canonical revision and epoch on persistent writes')
    draft=dict(op='create',id='47eb0000-0000-4000-8000-000000000001',kind='profile',expected=0,slug='example',title='One',document={'title':'One'},digest='a'*64)
    assert request('draft ',**draft)==1
    draft.update(op='update',expected=1,title='Two',document={'title':'Two'},digest='b'*64)
    assert request('draft ',**draft)==2
    assert request('draft ',**draft)==-409
    draft.update(op='history',expected=0)
    assert [r['title'] for r in request('draft ',**draft)]==['Two','One']
    draft.update(op='delete',expected=2)
    assert request('draft ',**draft)==0
    with sqlite3.connect(Path(root)/'remake-lab.sqlite') as db:
        assert db.execute('select count(*) from cloud_library_versions').fetchone()==(0,)
        assert db.execute('pragma integrity_check').fetchone()==('ok',)
    assert request('mirror ',generation=None,after='',target='',limit=5,id='',q='') is None
    print('PASS draft create, update, conflict, history, delete, integrity and absent registry')
