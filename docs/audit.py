"""Reconcile saved smoke observations with the shipped OpenAPI contract."""

import json
import re
from pathlib import Path

here = Path(__file__).resolve().parent
evidence = here / "evidence"
spec = json.loads((here.parent / "minimal/openapi.json").read_text())
entry = (evidence / "entry.log").read_text()
assert "Ran 10 tests" in entry and "\nOK\n" in entry
for path, operations in spec["paths"].items():
    for method, operation in operations.items():
        if method == "parameters":
            continue
        (success,) = [s for s in operation["responses"] if s.startswith("2")]
        pattern = path.removeprefix("/v1/").replace("{id}", "[a-z0-9-]+")
        for status in (success, "401"):
            assert re.search(
                rf"^{method.upper()} {pattern}(?:\?[^ ]+)? {status}$", entry, re.M
            )
        print(method.upper(), path, success, 401)
trace = (evidence / "entry.trace").read_text().splitlines()
runner = trace[0].split()[0]
children = {s.split()[0] for s in trace if "execve(" in s and s.split()[0] != runner}
assert children and any("bind(" in s for s in trace)
for line in trace:
    if "connect(" in line or "bind(" in line:
        assert 'inet_addr("127.0.0.1")' in line
    if line.split()[0] in children:
        assert not re.search(r" (?:connect|clone3?|v?fork|execveat)\(", line)
        if "execve(" in line:
            assert '/target/debug/minimal-cloud"' in line
graph = (evidence / "core.graph").read_text()
assert not re.search(r"tiktools|tiktok|ttl-sign|ttl-live", graph, re.I)
assert (
    "test opt_in_signed_process_lifecycle ... ok"
    in (evidence / "provider.log").read_text()
)
print(
    len(graph.splitlines()),
    "packages, no provider dependency or server-initiated connections",
)
