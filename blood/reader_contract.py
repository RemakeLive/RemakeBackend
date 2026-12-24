"""Real loopback HTTP responses from the public SDK test fixtures."""
from http.server import BaseHTTPRequestHandler, HTTPServer
from urllib.parse import urlsplit,parse_qs
import json,sys,subprocess,threading,uuid
from pathlib import Path
from tempfile import TemporaryDirectory

binary=Path(sys.argv[1]).resolve()
def plugin(version="1.0.0"):
    return dict(id="acme.plugin",latestStableVersion=version,
        metadataPath="/api/v1/registry/generations/17/files/index/ac/me/acme.plugin.json",
        versions=[dict(version=version,target="any",sha256="a"*64,size=100,yanked=False,keyRevoked=False,publisherApproved=True,advisory=None)])
def page(*items):
    return dict(generation=17,items=list(items),nextCursor=None)
def uid(n):return str(uuid.UUID(int=n))
def document(n,status='published'):
    return dict(id=uid(n),kind='template',slug='gift-rule',revision=1,title='Gift rule',sha256='a'*64,status=status)
target='x86_64-unknown-linux-gnu'
class Fixture(BaseHTTPRequestHandler):
    protocol_version="HTTP/1.1"
    def log_message(self,*args):pass
    def do_GET(self):
        self.server.calls.append((urlsplit(self.path),self.headers.get('authorization')))
        data=json.dumps(self.server.reply).encode()
        self.server.anonymous=not self.headers.get("cookie") and not self.headers.get("authorization") and not int(self.headers.get("Content-Length","0"))
        self.send_response(getattr(self.server,"status",200))
        self.send_header('Content-Type','application/json')
        self.send_header('Content-Length',str(len(data)))
        self.end_headers()
        self.wfile.write(data)

def exchange(server,reply,valid=True,resource='plugins',**params):
    server.reply=reply
    query=dict(port=server.server_port,resource=resource,**params)
    if resource=='plugins': query['generation']=17
    with TemporaryDirectory() as cwd:
        run=subprocess.run([binary,'catalog-read'],input=json.dumps(query),text=True,capture_output=True,cwd=cwd,timeout=8,check=True)
    value=json.loads(run.stdout)
    assert value==(reply if valid else dict(error='protocol')),(query,value,server.calls[-1:])
    u,auth=server.calls[-1]
    assert auth is None and u.path=='/api/v2/catalog/'+resource+('/'+params['id'] if 'id' in params else '')
    assert parse_qs(u.query)=={k:[str(v)] for k,v in query.items() if k not in ('port','resource','id')}

def catalog_accepts_release_semver_up_to_backend_128_byte_limit(server):
    for n in (64,128,129):
        version='1.0.0+'+'a'*(n-6)
        assert len(version)==n
        p=plugin(version)
        start=len(server.calls)
        exchange(server,page(p),n<=128)
        exchange(server,dict(generation=17,plugin=p),n<=128,id='acme.plugin')
        assert len(server.calls)==start+2

def filtered_public_catalog_uses_target_query_and_monotonic_pagination(server):
    exchange(server,page(plugin()),target=target,q='gift & chat')
    exchange(server,dict(generation=17,plugin=plugin()),id='acme.plugin',target=target)
    for after,items,cursor in [(20,[document(i) for i in range(21,71)],uid(70)),(70,[],None)]:
        exchange(server,dict(items=items,nextCursor=cursor),resource='documents',after=uid(after),kind='template',q='gift & chat')

def filtered_catalog_rejects_generation_cursor_target_and_trust_path_drift(server):
    a,b,c=plugin(),plugin(),plugin()
    a['metadataPath']='https://other.example/root.json'
    b['versions'][0]['target']='aarch64-apple-darwin'
    c['latestStableVersion']='2.0.0'
    for reply in [page(plugin())|dict(generation=16),page(plugin(),plugin()),page()|dict(nextCursor='acme.plugin'),page(a),page(b),page(c),page()|dict(rootKeys=[])]:
        exchange(server,reply,False,target=target)
    exchange(server,dict(items=[document(4,'draft')],nextCursor=None),False,resource='documents')

def protocol(server,resource,reply,expected=None,status=200,**params):
    before=len(server.calls)
    server.reply,server.status=reply,status
    query=dict(port=server.server_port,resource=resource,**params)
    with TemporaryDirectory() as cwd:
        out=subprocess.run([binary,'catalog-read'],input=json.dumps(query),text=True,capture_output=True,cwd=cwd,timeout=8,check=True)
    value=json.loads(out.stdout)
    assert value==(expected or reply),(resource,value if len(out.stdout)<600 else 'oversize',out.stderr)
    if expected==dict(error='configuration'):
        assert before==len(server.calls)
        return
    assert len(server.calls)==before+1
    url,auth=server.calls[-1]
    path='/api/v2/catalog/'+resource
    if resource=='capabilities':path='/api/v2/capabilities'
    if resource=='version-pages':path='/api/v2/catalog/plugins/'+params['id']+'/version-pages'
    assert url.path==path and auth is None and server.anonymous
    assert parse_qs(url.query)=={k:[str(v)] for k,v in params.items() if k!='id'}
    return value

def announce(**changes):
    sync=dict(basePath='/api/v2/sync',schemaVersion=2,collections=['plugin-selections','rule-templates','profiles','plugin-settings','preferences'],
              maxRecords=1000,maxBytes=8388608,maxDocumentBytes=262144,conflictStatus=409,expiredCursorStatus=410,preconditionsRequired=True)
    return dict(apiVersion=2,instanceMode='single',userConfigurableRegistries=False,sync=sync|changes,catalog=dict(ignored='additional capabilities remain extensible'))
caps=dict(maxRecords=1000,maxDocumentBytes=262144,variables=False,writeEpochBarrier=False,requireWriteEpoch=False)
bad=dict(error='protocol')
def workspace_capability_discovery_is_anonymous_and_checks_contract(server):
    protocol(server,'capabilities',announce(),caps)
    for doc in (announce(preconditionsRequired=False),announce(collections=['preferences']*2),
                announce(basePath='https://attacker.invalid/api/v2/sync'),announce()|dict(padding='x'*65536)):
        protocol(server,'capabilities',doc,bad)
    protocol(server,'capabilities',{},dict(error='http',status=404),404)

def epoch_capability_is_optional_and_validates_fixed_contract(server):
    barrier=dict(epochPath='/api/v2/sync/write-epoch',barrierPath='/api/v2/sync/write-barrier',header='X-Workspace-Write-Epoch',staleStatus=412)
    partial=barrier|dict(requireEpochPath='/api/v2/sync/require-write-epoch')
    protocol(server,'capabilities',announce(),caps)
    protocol(server,'capabilities',announce(writeEpochBarrier=barrier),caps|dict(writeEpochBarrier=True))
    protocol(server,'capabilities',announce(writeEpochBarrier=partial|dict(missingEpochStatus=428)),caps|dict(writeEpochBarrier=True,requireWriteEpoch=True))
    for wrong in (partial,barrier|dict(barrierPath='https://wrong.invalid/barrier')):
        protocol(server,'capabilities',announce(writeEpochBarrier=wrong),bad)

def token(**kw):
    import base64
    return base64.urlsafe_b64encode(json.dumps(kw,separators=(',',':')).encode()).decode().rstrip('=')

def bounded_catalog_pages_validate_cursors_and_keep_integer_precision(server):
    g=9007199254740993
    sc=token(kind='summary',generation=g,q='acme',target='linux',last='acme.plugin')
    vc=token(kind='versions',generation=g,id='acme.plugin',target='linux',version='1.0.0',last_target='any')
    def summary(id):
        return dict(id=id,metadataPath=f'/api/v1/registry/generations/{g}/files/index/ac/me/{id}.json',latestStableVersion='1.0.0')
    def version(v):
        return dict(version=v,target='any',sha256='a'*64,size='9007199254740995',yanked=False,keyRevoked=False,publisherApproved=True,advisory=None)
    protocol(server,'pagination-capabilities',dict(schemaVersion=1,summaryPath='/api/v2/catalog/plugin-summaries',versionPagePath='/api/v2/catalog/plugins/{id}/version-pages',maxItems=50,maxBytes=524288,versionOrder='ascii-version-target'))
    data=dict(generation=str(g),items=[summary('acme.plugin')],nextCursor=sc)
    first=protocol(server,'plugin-summaries',data,q='acme',target='linux')
    assert first['generation']==str(g)
    params=dict(target='linux',generation=g,cursor=first['nextCursor'])
    protocol(server,'plugin-summaries',{},dict(error='configuration'),q='other',**params)
    second=protocol(server,'plugin-summaries',data|dict(items=[summary('acme.second')],nextCursor=None),q='acme',**params)
    assert second['items'][0]['id']=='acme.second'
    data=dict(generation=str(g),items=[version('1.0.0')],nextCursor=vc,id='acme.plugin',metadataPath=summary('acme.plugin')['metadataPath'])
    first=protocol(server,'version-pages',data,target='linux',generation=g,id='acme.plugin')
    assert first['items'][0]['size']=='9007199254740995'
    params['cursor']=first['nextCursor']
    protocol(server,'version-pages',{},dict(error='configuration'),id='other',**params)
    second=protocol(server,'version-pages',data|dict(items=[version('1.0.1')],nextCursor=None),id='acme.plugin',**params)
    assert second['items'][0]['version']=='1.0.1'

def bounded_catalog_rejects_wrong_paths_extra_fields_and_oversized_bodies(server):
    root='/api/v1/registry/generations/17/files/index/'
    plain=dict(generation='17',items=[],nextCursor=None)
    item=dict(id='ab..foo',metadataPath=root+'ab/../ab..foo.json',latestStableVersion=None)
    wrong=token(kind='summary',generation=18,q=None,target=None,last='hotkeys')
    other=dict(id='hotkeys',metadataPath=root+'ho/tk/hotkeys.json',latestStableVersion=None)
    for diff in (dict(items=[item]),dict(extra=1),dict(generation='017'),dict(items=[other],nextCursor=wrong)):
        protocol(server,'plugin-summaries',plain|diff,bad,generation=17)
    protocol(server,'plugin-summaries',plain|dict(items=[item|dict(metadataPath=root+'ab..foo.json')]),generation=17)
    protocol(server,'plugin-summaries',plain|dict(padding='x'*524288),bad,generation=17)

with HTTPServer(('127.0.0.1',0),Fixture) as server:
    server.calls=[]
    t=threading.Thread(target=server.serve_forever,daemon=True)
    t.start()
    try:
        for test in [catalog_accepts_release_semver_up_to_backend_128_byte_limit,
                     filtered_public_catalog_uses_target_query_and_monotonic_pagination,
                     filtered_catalog_rejects_generation_cursor_target_and_trust_path_drift,
                     workspace_capability_discovery_is_anonymous_and_checks_contract,
                     epoch_capability_is_optional_and_validates_fixed_contract,
                     bounded_catalog_pages_validate_cursors_and_keep_integer_precision,
                     bounded_catalog_rejects_wrong_paths_extra_fields_and_oversized_bodies]:
            before=len(server.calls)
            test(server)
            print('PASS',test.__name__,len(server.calls)-before,'requests')
    finally:
        server.shutdown()
        t.join()
