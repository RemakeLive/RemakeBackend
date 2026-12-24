"""Benchmark just the two rules, using the same host module, tests and build script."""
import json
import os
from pathlib import Path
import shutil
import subprocess
import tempfile
import time

HERE = Path(__file__).resolve().parent
CRATE = HERE.parents[1] / "crates/cloud-persistence"


def bench(root, clever, job, repeat):
    folder = root / f"{job}-{repeat}-{clever}"
    host = folder / "crates/host"
    source = folder / "experiments/clever"
    host.mkdir(parents=True)
    source.mkdir(parents=True)
    for file in ("pagination.clvr", "clever-toolchain"):
        shutil.copy(HERE / file, source)
    shutil.copy(CRATE / "build.rs", host)
    shutil.copy(CRATE / "src/pagination.rs", host / "lib.rs")
    (host / "Cargo.toml").write_text("""[package]
name = "page-bench"
version = "0.1.0"
edition = "2021"
[lib]
path = "lib.rs"
doctest = false
[features]
clever-pagination = ["dep:cc"]
[build-dependencies]
cc = { version = "=1.11.3", optional = true }
""")
    cmd = ["cargo", job, "--offline", "--quiet"]
    if clever:
        cmd += ["--features", "clever-pagination"]
    subprocess.run(["cargo", "generate-lockfile", "--offline", "--quiet"], cwd=host, check=True)
    result = {}
    for stage in ("clean", "warm", "edited"):
        if stage == "edited":
            file = source / "pagination.clvr" if clever else host / "lib.rs"
            before = "limit > 62" if clever else "saturating_mul(8)"
            after = "limit >= 63" if clever else "saturating_mul(4 + 4)"
            assert before in file.read_text()
            file.write_text(file.read_text().replace(before, after))
        start = time.perf_counter()
        subprocess.run(cmd, cwd=host, check=True, stdout=subprocess.DEVNULL)
        result[stage] = round((time.perf_counter() - start) * 1000, 2)
    return result


if __name__ == "__main__":
    with tempfile.TemporaryDirectory() as tmp:
        for repeat in range(int(os.environ.get("RUNS", 3))):
            for job in ("build", "check", "test"):
                for clever in (False, True)[::(-1 if repeat % 2 else 1)]:
                    print(json.dumps(dict(run=repeat + 1, job=job, clever=clever,
                                          ms=bench(Path(tmp), clever, job, repeat))), flush=True)
