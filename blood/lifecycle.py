"""Exercise actual argv startup, migration transaction boundaries and signal cleanup."""
from pathlib import Path
import re
import signal
import socket
import sqlite3
import subprocess
import sys
import tempfile
import time

from contract import request
from freeze_schema import reference, ddl

exe=Path(sys.argv[1]).resolve()
port=18967

def invoke(cmd, ok=True):
    p=subprocess.run([exe,cmd],cwd=root,env={},stdin=subprocess.DEVNULL,capture_output=True,timeout=15)
    assert (p.returncode==0)==ok, (cmd,p.returncode,p.stderr)

def free():
    with socket.socket() as sock:
        sock.setsockopt(socket.SOL_SOCKET,socket.SO_REUSEADDR,1)
        sock.bind(('127.0.0.1',port))

with tempfile.TemporaryDirectory() as d:
    root=Path(d)
    db=root/'remake-lab.sqlite'
    free()
    invoke('unknown',False)
    assert not db.exists()
    baseline=reference(root)
    invoke('migrate')
    free()
    invoke('migrate')
    actual=ddl(db)
    normalize=lambda q: re.sub(r'\s+',' ',q).strip()
    mismatch=[k for k,q in baseline.items() if normalize(actual.get(k,''))!=normalize(q)]
    assert not mismatch, mismatch
    with sqlite3.connect(db) as cn:
        assert cn.execute('PRAGMA integrity_check').fetchall()==[('ok',)]
        assert not cn.execute('select * from cloud_sqlite_migrations').fetchall()
    print('PASS 106 reference objects, independent SQLite integrity, no false migration stamps')
    invoke('sample')
    for sig in (signal.SIGTERM,signal.SIGINT):
        p=subprocess.Popen([exe,'serve'],cwd=root,env={},stdin=subprocess.DEVNULL)
        try:
            for _ in range(500):
                assert p.poll() is None
                try:
                    assert request(port,'/health/live')[0]==200
                    break
                except ConnectionRefusedError:
                    time.sleep(.01)
            else:
                raise TimeoutError()
            assert request(port,'/health/ready')[0]==503
            assert request(port,'/api/v2/catalog/plugins')[1]['generation']==1
            p.send_signal(sig)
            assert p.wait(timeout=5)==0
        finally:
            if p.poll() is None:
                p.kill()
                p.wait()
        free()
        print('PASS restart, catalog persistence, fail-closed readiness, graceful',sig.name)
    with sqlite3.connect(db) as cn:
        cn.execute('UPDATE lab_schema SET version=999')
    invoke('migrate',False)
    invoke('serve',False)
    free()
    print('PASS refusal of future version before bind')

with tempfile.TemporaryDirectory() as d:
    root=Path(d)
    db=root/'remake-lab.sqlite'
    with sqlite3.connect(db) as cn:
        cn.execute('CREATE TABLE cloud_notifications(id INTEGER)')
    invoke('migrate',False)
    assert list(ddl(db))==['cloud_notifications']
    print('PASS rollback of DDL on late conflict')
