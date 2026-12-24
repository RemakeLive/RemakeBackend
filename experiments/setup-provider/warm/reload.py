"""Run in a clean, disposable experiment checkout with a new local Postgres database."""
import json
import os
from pathlib import Path
import queue
import signal
import subprocess
import threading
import time
import urllib.request
from urllib.parse import urlparse

source = Path("crates/cloud-api/src/main.rs")
original = source.read_text()
assert original.count("cloud API listening") == 1
assert urlparse(os.environ["DATABASE_URL"]).hostname == "127.0.0.1"
assert os.environ["BIND_ADDR"].startswith("127.0.0.1:")
assert os.environ["REMAKE_DEV_ROOT"] == str(Path.cwd())
assert os.environ["WARM_DISPOSABLE"] == "yes"
base = Path(os.environ["CARGO_TARGET_DIR"]).absolute()
url = "http://" + os.environ["BIND_ADDR"] + "/health/live"


def read_lines(proc, q):
    for line in proc.stdout:
        q.put((time.monotonic(), line))
    q.put((0, ""))


def wait_for(q, token, timeout=180):
    end = time.monotonic() + timeout
    while True:
        t, line = q.get(timeout=max(0, end - time.monotonic()))
        if not line:
            raise RuntimeError("watcher exited before " + token)
        if token in line:
            return t
        if "build failed" in line or "not restarted" in line:
            raise RuntimeError("reload failed")


def probe():
    with urllib.request.urlopen(url, timeout=3) as resp:
        assert resp.status == 200
    return time.monotonic()


def block(key, indices):
    # Keep the inner cargo build target constant. Outer CLI modes have separate caches.
    alias = f"run -q --locked --offline --target-dir {base}-{key} -p devtools "
    env = dict(os.environ, RUST_LOG="info")
    if os.getenv("BACKEND_PAIR"):
        env.update(CARGO_TARGET_DIR=os.environ["BACKEND_" + key],
                   REMAKE_PREBIND_MIGRATIONS="1" if key == "B" else "0")
    elif key == "B":
        alias += "--no-default-features --features prebind-setup "
    q = queue.Queue()
    proc = subprocess.Popen(["cargo", "remake", "dev", "--no-db"], text=True,
                            env=dict(env, CARGO_ALIAS_REMAKE=alias + "--"),
                            stdout=subprocess.PIPE, stderr=subprocess.STDOUT,
                            start_new_session=True)
    threading.Thread(target=read_lines, args=(proc,q), daemon=True).start()
    try:
        wait_for(q, "watching for backend changes")
        wait_for(q, "cloud API listening")
        probe()
        for i in indices:
            marker = f"cloud API listening {key}-{i}"
            text = original.replace("cloud API listening", marker)
            start = time.monotonic()
            source.write_text(text)
            changed = wait_for(q, "rebuilding the backend")
            built = wait_for(q, "Finished")
            bound = wait_for(q, marker)
            end = probe()
            stages = dict(debounce=changed-start, cargo=built-changed,
                          restart=bound-built, total=end-start)
            if os.getenv("BACKEND_LINK_LOG"):
                records = Path(os.environ["BACKEND_LINK_LOG"]).read_text().splitlines()
                links = [s for s in records if s.endswith("/out/cloud_api")]
                assert env["CARGO_TARGET_DIR"] in links[-1]
                stages["link"] = float(links[-1].split()[0])
            print(json.dumps(["reload", i, key,
                              {k: round(v*1000, 3) for k,v in stages.items()}]), flush=True)
    finally:
        if proc.poll() is None:
            os.killpg(proc.pid, signal.SIGINT)
            try:
                proc.wait(timeout=10)
            except subprocess.TimeoutExpired:
                os.killpg(proc.pid, signal.SIGKILL)
                proc.wait()


try:
    if os.getenv("INTERLEAVE"):
        for i in range(7):
            for key in ("AB" if i % 2 else "BA"):
                block(key, [i])
    else:
        block("A", [0, 1, 2, 3])
        block("B", [0, 1, 2, 3, 4, 5, 6])
        block("A", [4, 5, 6])
finally:
    source.write_text(original)
