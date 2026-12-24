"""Non-networked checks of the development commands in a synthetic workspace."""
from pathlib import Path
from tempfile import TemporaryDirectory
import subprocess,sys,json
exe=Path(sys.argv[1]).resolve()
with TemporaryDirectory() as d:
    base=Path(d)
    def command(*args,raw=''):
        result=subprocess.run([exe,*args],input=raw,text=True,capture_output=True,cwd=base,check=True)
        if args: print('PASS',' '.join(args))
        return result.stdout
    (base/'Cargo.toml').write_text('[workspace]\n')
    command('dev','setup')
    source=base/'crates/cloud-api/src'
    source.mkdir(parents=True)
    (source/'check.rs').write_text('#[tokio::test]\n#[ignore = "requires CLOUD_TEST_DATABASE_URL"]\nasync fn local_test() {}\n')
    assert 'cloud-api' in json.loads(command('dev','inspect'))['members']
    assert 'local_test' in command('dev','discover')
    assert json.loads(command('dev','changes','crates/cloud-api/src/check.rs','README.md'))==['crates/cloud-api/src/check.rs']
    description=command('dev','db','describe',raw='postgres://cloud:discard-me@127.0.0.1/cloud')
    assert 'discard-me' not in description and 'cloud' in description
    assert json.loads(command('fixture-shape',raw='postgres://127.0.0.1/test_1'))
    assert not json.loads(command('fixture-shape',raw='postgres://127.0.0.1/other'))
    assert json.loads(command('config-plan',raw='{"port":"8080"}'))['bind']=='0.0.0.0:8080'
    # Write documents without caller-supplied slugs, titles or digests.
    import hashlib
    def revision(op,n,title='Example'):
        doc=dict(templateVersion=1,id='template-one',title=title,event=dict(name='Chat',trigger='chat'),
                 actions=[dict(name='Log',typeId='log',config={})])
        req=dict(op=op,id='ed3e0384-c135-432b-9811-ec79c906925e',kind='template',expected=n)
        if op in ('create','update'):
            req.update(document=doc)
        reply=json.loads(command(raw='draft '+json.dumps(req)))
        if op=='version' and 'sha256' in reply:
            body=json.dumps(doc,separators=(',',':'),sort_keys=True).encode()
            assert reply['sha256']==hashlib.sha256(body).hexdigest()
        return reply
    assert revision('create',0)==1
    assert revision('update',1,'Second')==2
    assert revision('update',1,'Third')==-409
    assert revision('version',1)['title']=='Example'
    assert [r['revision'] for r in revision('export',0)]==[1,2]
    assert revision('delete',2)==0
    assert revision('version',0)==dict(error='notFound')
    print('PASS SQLite library revision, digest, stale write, export and deletion')
    for op, text, expected in [
        ('uniqueId', '@someone', 'someone'),
        ('discoveryCursor', '20:abc-XYZ_1', dict(offset=20, searchId='abc-XYZ_1')),
        ('readinessReason', 'x'*1023+'é', 'x'*1023),
    ]:
        assert json.loads(command(raw=json.dumps(dict(op=op, text=text)))) == expected
        print('PASS', op)
    doc = dict(title='Gift alert', behavior=dict(type='gift-combo',visibleMs=4000,comboTimeoutMs=8000,minDiamonds=1),
               template='<template><p>{{ name }} sent {{ gift }}</p></template>')
    for path in ('relative',str(base/'missing'),str(base/'Cargo.toml')):
        out = subprocess.run([exe,'widget-check'],input=json.dumps(doc),text=True,capture_output=True,cwd=base,
                             env={'REMAKE_TOOLCHAIN_BIN':path},timeout=10,check=True)
        assert json.loads(out.stdout)==dict(error='compilerUnavailable')
    print('PASS widget compiler unavailable on relative, missing or wrong-digest paths')
    assert json.loads(command(raw=json.dumps(dict(op='advisory',values=[
        dict(severity='high',message=' use 2.x ',url='https://example.test/a')])))) == dict(
            severity='high',message='use 2.x',url='https://example.test/a')
    assert 'remote libsql' in json.loads(command(raw='{"op":"backupRestriction","text":"libsql://example.test"}'))
    plan = json.loads(command('config-plan', raw=json.dumps(dict(
        RTC_STUN_URLS='stun:example.test:3478',PEER_RELAY_URLS='https://relay.example/',
        GOOGLE_JWKS_REFRESH_SECONDS='1800'))))
    assert plan['relayUrls']==['https://relay.example'] and plan['stunUrls']==['stun:example.test:3478']
    assert plan['jwksPolicy']['refreshAfter']==1800
    print('PASS offline advisory, remote backup guard and configuration metadata')
