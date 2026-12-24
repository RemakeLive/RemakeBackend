"""Repeat the original no-Cargo test with the PATH trap outside the entire Blood process."""
import json
import os
from pathlib import Path
import subprocess
from tempfile import TemporaryDirectory

for profile in ('dev','release'):
    with TemporaryDirectory() as temp:
        shim = Path(temp,'cargo')
        calls = Path(temp,'calls')
        shim.write_text(f"#!/bin/sh\necho cargo >> '{calls}'\nexit 1\n")
        shim.chmod(0o755)
        env=dict(os.environ,PATH=temp+os.pathsep+os.environ['PATH'],
                 REMAKE_DEV_START_TIMEOUT_SECS='2',BLOOD_NO_VERDICT_CACHE='1')
        args=['blood','test','remake.db_up_never_invokes_cargo','--engine','native','--json']
        if profile=='release':
            args.append('--release')
        report=json.loads(subprocess.check_output(args,env=env,timeout=300))
        assert report['ok'] and report['release']==(profile=='release')
        assert report['executed']==report['passed']==1 and report['cached']==0
        assert report['choices'][0]['name']=='remake.db_up_never_invokes_cargo'
        assert not calls.exists()
        Path(f'results/startup-{profile}.json').write_text(json.dumps(dict(
            cargo_invocations=0,shim_scope='whole test process and inherited PATH',native=report),indent=2)+'\n')
        print('PASS',profile,'one isolated startup test, zero Cargo calls')
