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

trace = (base/"entry.trace").read_text().splitlines()
runner = trace[0].split()[0]
assert any("bind(" in line for line in trace)
for line in trace:
    if "connect(" in line or "bind(" in line:
        assert 'inet_addr("127.0.0.1")' in line
    if line.split()[0] != runner:
        assert not re.search(r" (?:connect|clone3?|v?fork)\(",line)
    if "execve(" in line and line.split()[0] != runner:
        assert '/target/debug/minimal-cloud"' in line
print("Only the test runner initiated connections, all loopback")
assert not re.search(r"ttl-sign|ttl-live|tiktools|tiktok", (base/"minimal-cloud.graph").read_text(),re.I)
assert passed("core")=={"tests::preferences_v1_accepts_only_typed_fields"}
assert passed("host")=={"opt_in_signed_process_lifecycle"}
assert "Ran 4 tests" in (base/"entry.log").read_text()
print("Core, entry and explicit provider lanes verified")
