"""Run from bun-backend with a dedicated BUN_PG_FIXTURE and matching client tools."""

import json, os, subprocess, time, statistics
from pathlib import Path

ids = json.load(open("lanes.json"))
subprocess.run(["python3", "lane-inventory.py"], check=True)


def cli(args, enabled=True, status=0):
    env = os.environ.copy()
    env.update(
        BUN_SQLD_FIXTURE=os.environ["BUN_SQLD_FIXTURE"] if enabled else "",
        BUN_PG_DRILL="1" if enabled else "",
        BUN_PG_FIXTURE=os.environ["BUN_PG_FIXTURE"] if enabled else "",
    )
    start = time.monotonic()
    p = subprocess.run(
        ["bun", "dev.ts", "--json", *args], env=env, stdout=subprocess.PIPE
    )
    elapsed = (time.monotonic() - start) * 1000
    assert p.returncode == status
    return json.loads(p.stdout), elapsed


def check(run):
    kind = run["kind"]
    assert (
        sorted(c["id"] for c in run["cases"])
        == sorted(ids[kind])
        == sorted(run["expected"])
    )
    assert all(c["status"] == "passed" for c in run["cases"])
    assert (
        run["status"] == "passed"
        and not run["missing"]
        and not run["unexpected"]
        and not run["skipped"]
    )
    assert run["durationMs"] > 0 and len(ids[kind]) == run["passed"]


e = Path("evidence")
blocked = []
for k in ["postgres", "recovery", "sqld"]:
    r = cli(["test", "--" + k], False, 1)[0]["runs"][0]
    assert r["status"] == "not_run" and r["passed"] == 0 and r["missing"] == ids[k]
    blocked.append(r)
(e / "cli-missing.json").write_text(json.dumps(blocked, indent=2) + "\n")
samples = []
for i in range(3):
    for mode in (False, True):
        r, t = cli(["test", "--unit"], mode)
        check(r["runs"][0])
        samples.append(
            dict(fixture=mode, scope="unit", elapsedMs=t, count=len(ids["unit"]))
        )
    assert cli(["report"])[0]["tests"]["status"] == "not_run"
    r, t = cli(["test", "--all"])
    assert [item["kind"] for item in r["runs"]] == list(ids)
    for item in r["runs"]:
        check(item)
    samples.append(
        dict(fixture=True, scope="all", elapsedMs=t, count=sum(map(len, ids.values())))
    )
    report = cli(["report"])[0]["tests"]
    assert report["runs"] == r["runs"] and report["status"] == "passed"
    if i < 2:
        cli(["test", "--recovery"], False, 1)
(e / "cli.json").write_text(json.dumps(r, indent=2) + "\n")
(e / "cli-timing.json").write_text(json.dumps(samples, indent=2) + "\n")
for scope in ("unit", "all"):
    print(
        scope, statistics.median(s["elapsedMs"] for s in samples if s["scope"] == scope)
    )
