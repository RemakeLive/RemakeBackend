"""Disposable source copies. Use from blood/ with toolchains already installed."""
from contract import fixture, seed, running, request, V2, BINARY
from pathlib import Path
import subprocess, tempfile, csv, sys, shutil, time

RUST = 'cfa05cee6e5b82bd93f90935e144b9b9f36123bb'
output = csv.writer(sys.stdout,lineterminator='\n')
output.writerow(['pair','variant','phase','seconds'])


def measure(cmd, directory):
    start = time.perf_counter()
    subprocess.run(cmd,cwd=directory,stdout=subprocess.DEVNULL,check=True)
    return time.perf_counter()-start


with tempfile.TemporaryDirectory() as tmp:
    root = Path(tmp)
    rust = root / 'original'
    rust.mkdir()
    archive = subprocess.check_output(['git','archive',RUST],cwd='..')
    subprocess.run(['tar','xf','-','-C',rust],input=archive,check=True)
    cargo = ['cargo','build','--locked','--offline','-p','cloud-api']
    output.writerow([-1,'rust','empty_target',measure(cargo,rust)])
    for pair in range(5):
        for variant in ['rust','blood'][::1 if pair%2==0 else -1]:
            original = variant=='rust'
            def log(phase, value):
                output.writerow([pair,variant,phase,value])
                sys.stdout.flush()

            with tempfile.TemporaryDirectory(dir=root) as temp:
                data = Path(temp)
                if original:
                    cwd, cmd = rust,cargo
                    src = rust/'crates/cloud-api/src/catalog_pages.rs'
                    binary = rust/'target/debug/cloud-api'
                    measure(['cargo','clean','--offline','-p','cloud-api'],rust)
                else:
                    cwd = data/'project'
                    cwd.mkdir()
                    for p in [*Path('.').glob('*.blood'),Path('package.lock')]:
                        if p.is_file():
                            shutil.copy(p,cwd)
                    log('fetch',measure(['blood','pkg','fetch'],cwd))
                    src = cwd/'http.blood'
                    binary = cwd/'lab'
                    cmd = ['blood','build','remake.main','--dev','-o','lab']
                log('app_rebuild' if original else 'fresh_project',measure(cmd,cwd))
                log('warm',measure(cmd,cwd))
                env = fixture(data,binary) if original else None
                if not original:
                    seed(binary,data)
                text = src.read_text()
                old,new = 'ascii-version-target','ascii-version-target-probe'
                assert text.count(old)==1
                try:
                    start = time.perf_counter()
                    src.write_text(text.replace(old,new))
                    measure(cmd,cwd)
                    with running(binary,data,env) as (port,*_):
                        assert request(port,V2+'pagination-capabilities')[1]['versionOrder']==new
                        log('edit_to_changed_http',time.perf_counter()-start)
                finally:
                    src.write_text(text)
