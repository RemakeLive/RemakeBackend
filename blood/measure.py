"""Run from blood/. Python orchestrates verification only. The executable is Blood."""
import csv
import os
from pathlib import Path
import re
import subprocess
import sys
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
            assert count == 41, log
        else:
            assert "executed=41 passed=41 failed=0" in log, log
        writer.writerow([i, name, 'focused_tests', elapsed])


def main():
    with open('results/tests.csv') as f:
        names = [row['test'].split('::')[-1] for row in csv.DictReader(f) if row['blood_case']]
    assert len(names) == 41
    cases = [
        ('rust', ['cargo', 'test', '--workspace', '--offline', '--locked', '--', *names], HERE.parent),
        ('blood', ['blood', 'test', '--engine', 'native', *[v for name in names for v in ('-k', name)]], HERE),
    ]
    writer = csv.writer(sys.stdout, lineterminator='\n')
    writer.writerow(['pair', 'implementation', 'phase', 'seconds'])
    for _,cmd,directory in cases:
        timed(cmd,directory)
    for i in range(5):
        run_pair(i, writer, cases)
        sys.stdout.flush()


if __name__ == '__main__':
    main()
