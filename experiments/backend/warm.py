"""Run from the repo root with pinned providers and separate build caches."""
import json
import os
import subprocess
import time

for i in range(7):
    for key in ("AB" if i % 2 else "BA"):
        flags = ["--no-default-features", "--features", "prebind-migrations,prebind-catalog"]
        cmd = ["cargo", "build", "--offline", "--locked", "-p", "cloud-api", "--message-format=json"]
        env = dict(os.environ, CARGO_TARGET_DIR=os.environ["BACKEND_" + key])
        t = time.monotonic()
        out = subprocess.check_output(cmd + (flags if key == "B" else []), env=env)
        elapsed = time.monotonic() - t
        artifacts = [row for row in map(json.loads, out.splitlines()) if row["reason"] == "compiler-artifact"]
        if i:
            assert artifacts and all(row["fresh"] for row in artifacts)
            print(json.dumps(["build", i, key, {"total": round(elapsed * 1000, 3), "fresh": len(artifacts)}]))
