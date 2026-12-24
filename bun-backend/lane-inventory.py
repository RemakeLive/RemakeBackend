"""Regenerate only after reviewing changes to the test inventory."""

import json, re, sys
from pathlib import Path

lanes = {name: [] for name in ("unit", "local", "postgres", "recovery", "sqld")}
for path in sorted(Path(".").glob("*.test.ts")):
    for line in path.read_text().splitlines():
        m = re.match(r'^( *)test\("([^"]+)"', line)
        if not m:
            continue
        lane = (
            "unit"
            if path.name.split(".")[0]
            in ("contracts", "media", "wire", "config", "planning")
            else "local"
        )
        if m[1]:
            assert path.name.split(".")[0] in (
                "postgres",
                "pg-app",
                "admin-read",
                "epochs",
                "ordinary",
                "sqld",
                "integrations",
                "recovery",
            ), line
            lane = (
                "sqld"
                if path.name == "sqld.test.ts"
                else "recovery" if path.name == "recovery.test.ts" else "postgres"
            )
        lanes[lane].append(path.name + "::" + m[2])
ids = sum(lanes.values(), [])
assert len(ids) == len(set(ids))
dest = Path("lanes.json")
data = json.dumps(lanes, indent=2) + "\n"
if "--write" in sys.argv:
    dest.write_text(data)
assert data == dest.read_text(), "Review lanes.json then regenerate with --write"
print({k: len(v) for k, v in lanes.items()})
