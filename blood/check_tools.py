"""Non-networked checks of the development commands in a synthetic workspace."""
from pathlib import Path
from tempfile import TemporaryDirectory
import subprocess,sys,json
exe=Path(sys.argv[1]).resolve()
with TemporaryDirectory() as d:
    base=Path(d)
    def command(*args,raw=''):
        result=subprocess.run([exe,*args],input=raw,text=True,capture_output=True,cwd=base,check=True)
        print('PASS',' '.join(args))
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
