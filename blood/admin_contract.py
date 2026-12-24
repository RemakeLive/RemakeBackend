"""Run the original Node fixtures and assertions against the preflight entry point."""
import json
from pathlib import Path
import subprocess
import sys
from tempfile import TemporaryDirectory

source = Path('../scripts/test-admin-e2e-server.cjs').read_text()
original = 'spawnSync(process.execPath, [launcher],'
assert source.count(original) == 1
binary = str(Path(sys.argv[1]).resolve())
with TemporaryDirectory() as directory:
    harness = Path(directory, 'admin.cjs')
    harness.write_text(source.replace(original, f'spawnSync({json.dumps(binary)}, ["admin-preflight"],'))
    subprocess.run(['node', '--test', '--test-reporter=tap', str(harness)], cwd=directory, check=True)
    for suffix in ('', '_round_2'):
        env = dict(CLOUD_ADMIN_E2E_DATABASE_URL='postgres://fixture@127.0.0.1:5432/cloud_admin_e2e'+suffix)
        out = subprocess.run([binary, 'admin-preflight'], cwd=directory, env=env, timeout=5,
                             check=True, capture_output=True, text=True)
        assert out.stdout == 'preflight only, launch unsupported'
    assert list(Path(directory).iterdir()) == [harness]
