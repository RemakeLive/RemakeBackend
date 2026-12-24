"""Measure a server-only edit through the existing workspace test command."""
import json
import os
from pathlib import Path
import subprocess
import time

assert os.environ["WARM_DISPOSABLE"] == "yes"
file = Path("crates/cloud-api/src/main.rs")
original = file.read_text()
assert original.count("cloud API listening") == 1
test = "embedded_migrations_match_sqlx_resolver"
try:
    for i in range(7):
        for key in ("AB" if i % 2 else "BA"):
            marker = f"cloud API listening {key}-{i}"
            cmd = ["cargo", "test", "--workspace", "--locked", "--offline", "--no-fail-fast"]
            if key == "B":
                cmd += ["--no-default-features", "--features",
                        "cloud-api/prebind-migrations,cloud-api/prebind-catalog,devtools/local-setup"]
            file.write_text(original.replace("cloud API listening", marker))
            start = time.monotonic()
            out = subprocess.check_output(cmd + [test], text=True)
            end = time.monotonic()
            assert f"test readiness::{test} ... ok" in out
            print(json.dumps(["edit-test", i, key, {"total":round((end-start)*1000,3)}]),flush=True)
finally:
    file.write_text(original)
