"""Black-box verification. Only the compiled standalone executable is invoked."""
import json
from pathlib import Path
import subprocess
import sys
import tempfile

binary = Path(sys.argv[1] if len(sys.argv) > 1 else 'remake').resolve()
baseline = json.loads(Path('results/catalog.json').read_text())
checks = []


def call(op, **params):
    request = dict(op=op, **params)
    result = subprocess.run([binary], input=json.dumps(request), text=True,
                            cwd=tmp, env={}, capture_output=True, check=True, timeout=5)
    answer = json.loads(result.stdout)
    checks.append((request, answer))
    return answer


with tempfile.TemporaryDirectory() as tmp:
    products, summaries, cards = [page['items'][0] for page in baseline]
    actual = call('releases', id='sample.demo')
    assert actual['id'] == products['id']
    assert actual['latestStableVersion'] == products['latestStableVersion']
    assert actual['items'] == [{k: v[k] for k in ('version', 'size', 'target')}
                               for v in products['versions']]
    assert call('versions', id='sample.demo')['items'] == sorted(
        actual['items'], key=lambda r: (r['version'], r['target']))
    batch = call('summaries')
    assert batch['generation'] == baseline[1]['generation']
    assert batch['items'] == [{k: summaries[k] for k in ('id', 'latestStableVersion')}]
    page = call('list', kind='plugin')
    for key in ('generation', 'apiVersion', 'dataState', 'nextCursor'):
        assert page[key] == baseline[2][key]
    item = page['items'][0]
    for key in ('identity','presentation','compatibility'):
        assert item[key] == cards[key]
    assert item['previewVersion'] == cards['releaseRef']['version']
    assert 'publication' not in item and 'releaseRef' not in item
    assert call('get', **item['identity']) == item
    assert call('resolve', items=[item['identity']])['items'] == [item]
    cursor = None
    found = []
    for _ in range(3):
        page = call('list', cursor=cursor, limit=2)
        found.extend(x['identity']['id'] for x in page['items'])
        cursor = page['nextCursor']
    assert not cursor and found == ['sample.demo','profile-1','profile-2','template-1','overlay-1']
    assert call('assetLabel', text='  Café  ') == 'Café'
    assert call('overlayTitle', text='a\nb') is None
    assert call('present', manifest={'name':' A ','categories':['Audio']})['categories'] == ['audio']
    assert call('equivalent', values=[{'x':1}, {'x':1.0}])
    assert call('variable', id='n', values=[dict(schemaVersion=1, name='n', type='number', value=12)])
    staged = dict(action='stage', key='tts')
    row = dict(collection='plugin-selections', key='tts', revision=4, deleted=True)
    entry = call('selections', changes=[staged,dict(action='apply',key='tts',record=row)])[0]
    assert entry['pending'] is None and entry['remote']['revision'] == 4
    assert call("completeFeed",feed=dict(after=0,current=3,revisions=[1,3],hasMore=False)) is False
    assert call("checkPackage",bundle=dict(title="Pack",items=[dict(kind="plugin",id="acme.alert",version="1.0.0",required=True)])) == "ok"
    assert call("libraryRecord",values=[dict(schemaVersion=2,origin="ui",revision="r1",snapshot={})])["revision"] == "r1"
    assert call("clientPage",values=[dict(items=[dict(identity=dict(kind="plugin",id="a.b"))])]) is True
    usage=dict(records=0,recordBytes=0,assets=0,assetBytes=0,overlays=0,overlayBytes=0,backups=0,backupBytes=0)
    assert call("planView",usage=usage)["limits"]["maxRecords"] == 1000
    for name in ['login','grant-role','serve','sign','migrate']:
        assert call(name) == {'error':'unsupportedOperation'}
    assert not list(Path(tmp).iterdir())

print(json.dumps(checks, indent=2, ensure_ascii=False))
