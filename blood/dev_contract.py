"""Compile the unchanged Rust assertions only. Their CARGO_BIN_EXE points at the Blood CLI."""
from pathlib import Path
import subprocess, os, sys, json, tempfile, shlex
root=Path(__file__).resolve().parents[1]
exe=Path(sys.argv[1]).resolve()
with tempfile.TemporaryDirectory() as tmp:
    shim=Path(tmp)/'remake-dev'
    shim.write_text('#!/bin/sh\nexec '+shlex.quote(str(exe))+' dev "$@"\n')
    shim.chmod(0o700)
    artifacts=subprocess.check_output(['cargo','test','--offline','--locked','-p','devtools','--test','cli','--no-run','--message-format=json'],cwd=root,text=True)
    dirs=set()
    deps={}
    for item in map(json.loads,artifacts.splitlines()):
        for name in item.get('filenames',[]):
            if name.endswith('.rlib'):
                dirs.add(str(Path(name).parent))
                deps[item['target']['name']]=name
    harness=Path(tmp)/'checks'
    cmd=['rustc','--edition=2021','--test','crates/devtools/tests/cli.rs','-o',str(harness)]
    for d in sorted(dirs): cmd.extend(['-L','dependency='+d])
    for dep in ['serde_json','tempfile']: cmd.extend(['--extern',dep+'='+deps[dep]])
    subprocess.run(cmd,cwd=root,env={**os.environ,'CARGO_BIN_EXE_remake-dev':str(shim)},check=True)
    subprocess.run([harness,'--test-threads=1'],cwd=tmp,check=True)
