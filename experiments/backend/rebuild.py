"""Benchmark trusted provider rebuilds in a disposable checkout, from repo root."""
import hashlib
import json
import os
from pathlib import Path
import shutil
import subprocess
import tempfile
import time

assert os.environ["WARM_DISPOSABLE"] == "yes"

for kind in ("migration", "catalog"):
    folder = Path("experiments") / (kind + "-provider")
    file = folder / "src/main.rs"
    original = file.read_text()
    out = folder / "target/debug" / folder.name
    command = ["cargo", "build", "--locked", "--offline", "--manifest-path", folder / "Cargo.toml"]
    with tempfile.TemporaryDirectory() as staging:
        try:
            for i in range(7):
                file.write_text(original.replace("    prebind::serve(",
                    f'    std::hint::black_box("implementation revision {i}");\n    prebind::serve('))
                start = time.monotonic()
                subprocess.run(command, check=True)
                built = time.monotonic()
                pin = hashlib.sha256(out.read_bytes()).hexdigest()
                dest = Path(staging) / pin
                assert not dest.exists()
                shutil.copy2(out, dest)
                assert hashlib.sha256(dest.read_bytes()).hexdigest() == pin
                end = time.monotonic()
                if i:
                    print(json.dumps([kind, i, round(1000*(built-start),3), round(1000*(end-built),3)]))
        finally:
            file.write_text(original)
            subprocess.run(command, check=True)
