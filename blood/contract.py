"""Run from repository root with Rust and Blood on PATH, no live services."""
import csv
import json
import os
from pathlib import Path
import secrets
import socket
import sqlite3
import subprocess
import shutil
import sys
import tempfile
import time
import urllib.request

API = Path("crates/cloud-api")
BINARY = Path("../target/debug/cloud-api").resolve()
VERSIONS = ["1.0.0", "1.0.0+02", "1.0.0+10", "1.9.0", "1.10.0", "2.0.0-alpha"]
ROUTES = ["v2/catalog/plugins", "v2/catalog/plugin-summaries", "v3/catalog/items?kind=plugin"]


def fixture(root, binary=BINARY):
    path = root / "local.db"
    path.touch(exist_ok=False)
    with socket.socket() as sock:
        sock.bind(("127.0.0.1", 0))
        address = "127.0.0.1:%d" % sock.getsockname()[1]
    env = dict(PATH=os.environ["PATH"], DATABASE_URL=f"sqlite:{path}",
               APP_ORIGIN="http://localhost:3000", BIND_ADDR=address,
               AUTH_SECRET=secrets.token_hex(32))
    subprocess.run([binary, "migrate"], env=env, check=True, stdout=subprocess.DEVNULL)
    with sqlite3.connect(path) as db:
        db.executescript("""
            PRAGMA foreign_keys=ON;
            INSERT INTO cloud_publishers(id,namespace,status) VALUES('p','sample','approved');
            INSERT INTO cloud_publisher_keys(id,publisher_id,status) VALUES('k','p','approved');
            INSERT INTO cloud_registry_generations(id,generation,status) VALUES('g',1,'active');
        """)
        for i, version in enumerate(VERSIONS):
            key = str(i)
            db.execute("""INSERT INTO cloud_upload_sessions
                VALUES(?,'p','fixture',?,1,?,?,'quarantined','2099-01-01',NULL,'2026-01-01')""",
                       (key, key, '0'*64, key))
            db.execute("""INSERT INTO cloud_plugin_releases
                (id,publisher_id,upload_id,publisher_key_id,plugin_id,version,target,status,requested_by,created_at)
                VALUES(?,'p',?,'k','sample.demo',?,'any','verified','fixture','2026-01-01')""",
                       (key, key, version))
            db.execute("""INSERT INTO cloud_registry_generation_releases
                (generation,plugin_id,version,release_id,sha256,size)
                VALUES(1,'sample.demo',?,?,?,1)""", (version, key, '0'*64))
    return env


from contextlib import contextmanager
from http.client import HTTPConnection

V2 = '/api/v2/catalog/'
V3 = '/api/v3/catalog/'
ITEMS = V3 + 'items'
PLUGINS = V2 + 'plugins'
PLUGIN = PLUGINS + '/sample.demo'
SUMMARY = V2 + 'plugin-summaries'
VERSION = PLUGIN + '/version-pages'
BATCH = {'items': [{'kind': 'plugin', 'id': i} for i in ['sample.demo','absent','sample.demo']]}
REQUESTS = [
    (V2+'pagination-capabilities', None), (PLUGINS,None), (PLUGIN,None), (SUMMARY,None),
    (VERSION,None), (ITEMS+'?kind=plugin',None), (ITEMS+'/plugin/sample.demo',None),
    (ITEMS+'/resolve', BATCH), (V2+'documents',None), (V3+'overlays',None)
]


def request(port, path, body=None):
    conn = HTTPConnection('127.0.0.1', port, timeout=4)
    try:
        conn.request('GET' if body is None else 'POST', path,
                     None if body is None else json.dumps(body), {'Content-Type':'application/json'})
        r = conn.getresponse()
        raw = r.read()
        return r.status, json.loads(raw) if raw and r.getheader('Content-Type','').startswith('application/json') else None
    finally:
        conn.close()


def lab(binary, root, command, success=True):
    p = subprocess.run([binary], input=command, text=True, cwd=root, capture_output=True, timeout=15)
    assert (p.returncode == 0) == success, (command[:50],p.returncode,p.stderr)
    return p.returncode


@contextmanager
def running(binary, root, env=None):
    port = int(env['BIND_ADDR'].split(':')[1]) if env else 18967
    with socket.socket() as s:
        s.setsockopt(socket.SOL_SOCKET,socket.SO_REUSEADDR,1)
        s.bind(('127.0.0.1',port))
    start = time.perf_counter()
    proc = subprocess.Popen([binary], stdin=subprocess.PIPE, cwd=root,
                            env=env or {'PATH':os.environ['PATH']}, stdout=subprocess.DEVNULL)
    try:
        if not env:
            proc.stdin.write(b'serve')
        proc.stdin.close()
        while proc.poll() is None and time.perf_counter()-start < 15:
            try:
                assert request(port,'/health/live')[0] == 200
                break
            except ConnectionRefusedError:
                time.sleep(.001)
        else:
            raise RuntimeError(('startup failed',proc.poll()))
        live = time.perf_counter() - start
        status, data = request(port, SUMMARY)
        assert status == 200 and data['items'][0]['latestStableVersion'] == '1.10.0', (status,data)
        yield port,live,time.perf_counter()-start
    finally:
        proc.terminate()
        proc.wait(timeout=10)


def projection(x):
    if isinstance(x,list):
        return [projection(y) for y in x]
    if not isinstance(x,dict):
        return x
    if 'identity' in x:
        return [x[k] for k in ('identity','presentation','compatibility')] + [
            x['releaseRef']['version'] if 'releaseRef' in x else x['previewVersion']]
    if 'version' in x:
        return [x[k] for k in ('version','target','size')]
    return {k:projection(v) for k,v in x.items()}


def workload(port):
    out = []
    for path, body in REQUESTS:
        status, item = request(port,path,body)
        assert status == 200, (path,status,item)
        out.append(item)
    assert [r['version'] for r in out[1]['items'][0]['versions']] == VERSIONS[::-1]
    assert [r['version'] for r in out[4]['items']] == sorted(VERSIONS)
    assert out[7]['missing'] == [BATCH['items'][1]] and len(out[7]['items']) == 2
    return out


def seed(binary,root):
    lab(binary,root,'migrate')
    lab(binary,root,'migrate')
    data = dict(generation=1,plugins=[dict(id='sample.demo',publisher='sample',manifest=dict(name=''),
                versions=[dict(version=v,target='any',size=1) for v in VERSIONS])],documents=[])
    lab(binary,root,'import '+json.dumps(data))
    return data


def pairs(binary):
    writer = csv.writer(sys.stdout,lineterminator='\n')
    writer.writerow(['pair','implementation','live_s','catalog_ready_s','100_requests_s'])
    reference = {}
    for pair in range(5):
        for kind in ['rust','blood'][::1 if pair%2==0 else -1]:
            with tempfile.TemporaryDirectory() as tmp:
                root = Path(tmp)
                env = fixture(root) if kind == 'rust' else None
                if not env:
                    seed(binary,root)
                with running(BINARY if env else binary,root,env) as (port,live,ready):
                    results = workload(port)
                    reference.setdefault(kind,results)
                    assert reference[kind] == results
                    start = time.perf_counter()
                    for _ in range(10):
                        assert workload(port) == results
                    writer.writerow([pair,kind,live,ready,time.perf_counter()-start])
    for i,(a,b) in enumerate(zip(reference['rust'],reference['blood'])):
        assert projection(a)==projection(b), (i,a,b)
    Path('results/wire.json').write_text(json.dumps(reference,indent=2)+'\n')


if __name__ == '__main__':
    pairs(Path(sys.argv[1]).resolve())
