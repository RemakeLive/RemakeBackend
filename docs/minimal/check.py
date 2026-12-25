"""Audit the captured evidence independently of the live fixtures."""
from pathlib import Path
import re

base = Path(__file__).parent / "evidence"


def rows(file):
    return [line.split("\t") for line in (base / file).read_text().splitlines()]


def passed(lane):
    return set(re.findall(r"^test (.+) \.\.\. ok$", (base / (lane+".log")).read_text(), re.M))


original = rows("original.tsv")
listing = (base / "list.log").read_text()
target = None
inventory = set()
for line in listing.splitlines():
    match = re.match(r" +Running (.+) \(target/debug/build/([^/]+)/", line)
    if match:
        target = match[2] + "/" + match[1]
    if line.endswith(": test"):
        inventory.add((target, line[:-6]))
assert inventory == {(t, n) for t, n, _, _ in original}
assert len(inventory) == len({n for _,n,_,_ in original}) == 470
for lane in ("default", "postgres", "recovery", "sdk", "sqld"):
    hits = passed(lane)
    if lane == "sdk":
        hits |= passed("epoch")
    assert hits == {n for _,n,l,_ in original if l==lane}
    print(lane, len(hits))
print("Excluded", [n for _,n,l,_ in original if l=="external"])

observations = rows("observed.tsv")
routes = rows("routes.tsv")
for success in (False, True):
    hit = {(m,p) for m,p,_ in routes for a,b,s,count in observations
           if int(count)>0 and m in (a,"ANY") and p==b and (not success or s.startswith("2"))}
    print("2xx" if success else "matched",len(hit),"/",len(routes))

def check_entry(folder, cases, graph_size):
    trace = (base / folder / "entry.trace").read_text().splitlines()
    runner = trace[0].split()[0]
    children = {line.split()[0] for line in trace if "execve(" in line and line.split()[0] != runner}
    assert children and any("bind(" in line for line in trace)
    for line in trace:
        if "connect(" in line or "bind(" in line:
            assert 'inet_addr("127.0.0.1")' in line
        if line.split()[0] in children:
            assert not re.search(r" (?:connect|clone3?|v?fork)\(", line)
            if "execve(" in line:
                assert '/target/debug/minimal-cloud"' in line
    graph = (base / folder / "minimal-cloud.graph").read_text()
    assert len(graph.splitlines()) == graph_size
    assert not re.search(r"ttl-sign|ttl-live|tiktools|tiktok", graph, re.I)
    assert passed(folder + "/core") == {"tests::preferences_v1_accepts_only_typed_fields"}
    assert passed(folder + "/host") == {"opt_in_signed_process_lifecycle"}
    entry = (base / folder / "entry.log").read_text()
    assert f"Ran {cases} tests" in entry and "\nOK\n" in entry
    if folder == "durable":
        for verb, path, status in [("PUT","documents/home",200),("GET","documents",200),
                                  ("GET","backup",200),("POST","backup",201),("GET","catalog",200)]:
            assert f"{verb} {path} {status}\n" in entry
            assert f"{verb} {path} 401\n" in entry
    print(folder, cases, "entry tests, core and SDK verified, loopback only, no server children")


check_entry(".", 4, 57)
check_entry("durable", 8, 64)
