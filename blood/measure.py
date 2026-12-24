"""Run from blood/. Python orchestrates verification only. The executable is Blood."""
import csv
import json
import os
from pathlib import Path
import re
import shutil
import subprocess
import sys
import tempfile
import time

HERE = Path.cwd()
ENV = dict(os.environ, BLOOD_NO_VERDICT_CACHE="1")


def timed(cmd, cwd, payload=None):
    t = time.perf_counter()
    p = subprocess.run(cmd, cwd=cwd, env=ENV, input=payload, stdout=subprocess.PIPE,
                       stderr=subprocess.STDOUT, text=True)
    seconds = time.perf_counter() - t
    if p.returncode:
        raise SystemExit(p.stdout)
    return seconds, p.stdout


def run_pair(i, writer, cases):
    for name, cmd, path in cases[::1 if i % 2 == 0 else -1]:
        elapsed, log = timed(cmd, path)
        if name == 'rust':
            count = sum(map(int, re.findall(r'test result: ok\. (\d+) passed', log)))
            assert count == 18, log
        else:
            assert "executed=18 passed=18 failed=0" in log, log
        writer.writerow([i, name, 'focused_tests', elapsed])


def main():
    with open('results/tests.csv') as f:
        names = [row['test'].split('::')[-1] for row in csv.DictReader(f) if row['blood_case']]
    assert len(names) == 18
    cases = [
        ('rust', ['cargo', 'test', '--workspace', '--offline', '--locked', '--', *names], HERE.parent),
        ('blood', ['blood', 'test', '--engine', 'native', *[v for name in names for v in ('-k', name)]], HERE),
    ]
    build = ['blood', 'build', 'remake.main', '--dev', '-o', 'remake']
    writer = csv.writer(sys.stdout, lineterminator='\n')
    writer.writerow(['pair', 'implementation', 'phase', 'seconds'])
    timed(build, HERE)
    for i in range(5):
        run_pair(i, writer, cases)
        with tempfile.TemporaryDirectory() as tmp:
            d = Path(tmp)
            for src in [*HERE.glob('*.blood'), HERE / 'package.lock']:
                if src.is_file():
                    shutil.copy(src, d)
            timed(['blood', 'pkg', 'fetch'], d)
            for phase in ('clean_project', 'warm'):
                elapsed, _ = timed(build, d)
                writer.writerow([i, 'blood', phase, elapsed])
            payload = '{"op":"get","kind":"profile","id":"profile-1"}'
            elapsed, out = timed(['./remake'], d, payload)
            assert json.loads(out)['presentation']['summary'] == 'Portrait'
            writer.writerow([i, 'blood', 'launch_reply', elapsed])
            src = d / 'presentation.blood'
            changed = src.read_text().replace('keys[i] == "en"', 'keys[i] == "fr"')
            start = time.perf_counter()
            src.write_text(changed)
            timed(build, d)
            _, out = timed(['./remake'], d, payload)
            elapsed = time.perf_counter() - start
            assert json.loads(out)['presentation']['summary'] == 'Mobile', out
            writer.writerow([i, 'blood', 'edit_reply', elapsed])
            sys.stdout.flush()


if __name__ == '__main__':
    main()
