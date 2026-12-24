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
        self.send_response(200)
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

with HTTPServer(('127.0.0.1',0),Fixture) as server:
    server.calls=[]
    t=threading.Thread(target=server.serve_forever,daemon=True)
    t.start()
    try:
        for test in [catalog_accepts_release_semver_up_to_backend_128_byte_limit,
                     filtered_public_catalog_uses_target_query_and_monotonic_pagination,
                     filtered_catalog_rejects_generation_cursor_target_and_trust_path_drift]:
            before=len(server.calls)
            test(server)
            print('PASS',test.__name__,len(server.calls)-before,'requests')
    finally:
        server.shutdown()
        t.join()
