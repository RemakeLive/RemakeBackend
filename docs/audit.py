"""Reconcile saved smoke observations with the shipped OpenAPI contract."""

import json
import re
from pathlib import Path

here = Path(__file__).resolve().parent
evidence = here / "evidence"
spec = json.loads((here.parent / "minimal/openapi.json").read_text())
entry = (evidence / "entry.log").read_text()
assert "Ran 10 tests" in entry and "\nOK\n" in entry
sessions = (evidence / "sessions.log").read_text()
assert "Ran 8 tests" in sessions and "\nOK\n" in sessions
for path, operations in spec["paths"].items():
    for method, operation in operations.items():
        # These recorded traces predate document restore. The live mode suite tests it.
        if method == "parameters" or operation["operationId"] in {
            "restoreDocument",
            "register",  # Covered by the hosted web suite after these traces.
            "listCapabilities",
            "liveRelay",
            "listOverlayTokens",
            "issueOverlayToken",
            "rotateOverlayToken",
            "revokeOverlayToken",
            "publishOverlayEvent",
            "overlayDocument",
            "overlayEvents",
            "overlayPlayer",
        }:
            continue
        (success,) = [s for s in operation["responses"] if s.startswith("2")]
        pattern = path.removeprefix("/v1/").replace("{id}", "[a-z0-9-]+")
        for status in (success, "401"):
            assert re.search(
                rf"^{method.upper()} {pattern}(?:\?[^ ]+)? {status}$",
                sessions if path == "/v1/session" else entry,
                re.M,
            )
        print(method.upper(), path, success, 401)
for mode, source in [("sqlite", "entry"), ("hosted", "hosted")]:
    trace = (evidence / f"{source}.trace").read_text().splitlines()
    runner = trace[0].split()[0]
    assert any("bind(" in s for s in trace)
    # The Python driver also sends requests from a ThreadPoolExecutor.
    clients = {runner}
    for line in trace:
        if line.split()[0] == runner and "CLONE_THREAD" in line:
            clients.update(re.findall(r"parent_tid=\[(\d+)\]", line))
        if "connect(" in line or "bind(" in line:
            assert 'inet_addr("127.0.0.1")' in line
        if line.split()[0] not in clients:
            assert not re.search(r" (?:connect|v?fork|execveat)\(", line)
            if re.search(r" clone3?\(", line):
                assert "CLONE_THREAD" in line
            if "execve(" in line:
                assert '/target/debug/minimal-cloud"' in line
    graph = (evidence / f"{mode}.graph").read_text()
    assert not re.search(r"tiktools|tiktok|ttl-sign|ttl-live", graph, re.I)
    assert "drizzle v0.5.0" in graph
    assert ("better-auth " in graph) == (mode == "hosted")
    assert ("libsql " in graph) == (mode == "hosted")
    assert ("rusqlite v0.40.2" in graph) == (mode == "sqlite")
    print(
        mode,
        len(graph.splitlines()),
        "packages, no provider dependency or outbound connection in the file-backed trace",
    )
assert (
    "test opt_in_signed_process_lifecycle ... ok"
    in (evidence / "provider.log").read_text()
)
assert "test local_roundtrip ... ok" in (evidence / "sdk.log").read_text()
assert "test loopback_sqld ... ok" in (evidence / "sqld.log").read_text()
transport = (evidence / "sqld.log").read_text()
for proof in [
    "Interrupted migration kept the pending marker",
    "Interrupted write retained the previous authenticated snapshot",
    "GET documents 503",
    "CLI and HTTP remote auth, two-server revision race, restart, backup, catalog and revocation passed",
]:
    assert proof in transport
print("Remote TLS fixture passed")
