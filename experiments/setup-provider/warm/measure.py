"""Run from a disposable archive of af39b2e. Use a fresh scratch parent for both copies and build caches."""
import hashlib
import json
import os
from pathlib import Path
import shutil
import subprocess
import tempfile
import time

if Path(".git").exists() or not Path(".warm-scratch").is_file():
    raise SystemExit("use a disposable archive with .warm-scratch as described in README")

root = Path.cwd()
local = root.parent / "warm-local"
local.mkdir()
provider = Path("experiments/setup-provider")
main = Path("crates/devtools/src/main.rs")
implementation = provider / "src/main.rs"
targets = {key: root.parent / ("warm-" + key) for key in ("A", "B", "provider")}
binary = targets["provider"] / "debug/setup-provider"
env = dict(os.environ)
test = ["--test", "cli", "setup_creates_the_config_and_the_gitignore_entry_once", "--", "--exact"]


def timed(fn):
    start = time.perf_counter()
    fn()
    return round(1000 * (time.perf_counter() - start), 3)


def cargo(key, action, measured=False):
    args = ["cargo", action, "--locked", "--offline"]
    if key == "provider":
        args += ["--manifest-path", str(provider / "Cargo.toml")]
    else:
        args += ["-p", "devtools"]
        if key == "B":
            args += ["--no-default-features", "--features", "prebind-setup"]
    if action == "test":
        args += test
    result = subprocess.run(args, cwd=local if key == "A" else root, env=dict(env, CARGO_TARGET_DIR=str(targets[key])),
                            capture_output=True, text=True)
    if result.returncode:
        raise RuntimeError(result.stderr + result.stdout)
    if action == "test":
        assert "1 passed" in result.stdout
    if measured:
        for line in result.stderr.splitlines():
            if "Compiling " in line:
                assert line.split()[1] in ("devtools", "setup-provider"), line


def stage():
    # Build is local and trusted. Copy to a private directory and verify independently.
    pin = hashlib.sha256(binary.read_bytes()).hexdigest()
    dest = staging / pin
    shutil.copy2(binary, dest)
    assert hashlib.sha256(dest.read_bytes()).hexdigest() == pin
    assert pin != env.get("REMAKE_SETUP_SHA256")
    env.update(REMAKE_SETUP_PROVIDER=str(dest), REMAKE_SETUP_SHA256=pin)


def probe(key):
    with tempfile.TemporaryDirectory() as d:
        result = subprocess.run([targets[key] / "debug/remake-dev", "setup", "--json"],
                                env=dict(env, REMAKE_DEV_ROOT=d), capture_output=True, check=True)
        assert len(json.loads(result.stdout)["created"]) == 2
        assert hashlib.sha256(Path(d, "devtools.toml").read_bytes()).hexdigest() == (
            "e5a0205459411e86bb2af83be3f92c63b0d1bb756ec6b0075997118eb00a4b4f")


def heavy_fixture():
    # No real database, records, external input, extension or network access.
    sql = """let db = rusqlite::Connection::open_in_memory().unwrap();
    let total: i64 = db.query_row("WITH RECURSIVE n(x) AS (VALUES(1) UNION ALL SELECT x+1 FROM n WHERE x<1000) SELECT sum(x) FROM n", [], |r| r.get(0)).unwrap();
    assert_eq!(total, 500500);
    """
    for file, start in [(main, "fn render_defaults() -> Result<String> {"),
                        (implementation, "pub fn render() -> prebind::Result<String> {")]:
        manifest = file.parents[1] / "Cargo.toml"
        text = manifest.read_text()
        dep = 'rusqlite = { package = "libsql-rusqlite", version = "=0.10.0"'
        if file == main:
            text = text.replace('["toml/display"]', '["toml/display", "dep:rusqlite"]')
            dep += ", optional = true"
        manifest.write_text(text.replace("[dependencies]", "[dependencies]\n" + dep + " }"))
        file.write_text(file.read_text().replace(start, start + "\n    " + sql))
        subprocess.run(["cargo", "metadata", "--manifest-path", manifest, "--format-version", "1",
                        "--offline", "--filter-platform", "x86_64-unknown-linux-gnu"],
                       stdout=subprocess.DEVNULL, check=True)


def run(fixture):
    shutil.copytree(root, local, dirs_exist_ok=True)
    source = main.read_text()
    provider_source = implementation.read_text()
    cargo("provider", "build")
    stage()
    for key in "AB":
        cargo(key, "build")
        cargo(key, "test")
        probe(key)
    # Pair zero primes incremental caches. Alternate order, same source edit for A and B.
    for i in range(7):
        for file in (main, local / main):
            file.write_text(source.replace("nothing to create", f"nothing to create {fixture}-{i}"))
        for key in ("AB" if i % 2 else "BA"):
            data = {}
            for name, action in [("edit", "build"), ("noop", "build"), ("edit_test", "test")]:
                data[name] = timed(lambda: cargo(key, action, True))
            data["setup"] = timed(lambda: probe(key))
            if i:
                print(json.dumps([fixture, i, key, data]), flush=True)

    for i in range(7):
        # A real implementation-only change preserved in machine code, identical output.
        marker = f'std::hint::black_box("{fixture} revision {i}");'
        for key in ("AB" if i % 2 else "BA"):
            data = {}
            if key == "A":
                start = "fn render_defaults() -> Result<String> {"
                (local / main).write_text(source.replace(start, start + marker))
            else:
                start = "pub fn render() -> prebind::Result<String> {"
                implementation.write_text(provider_source.replace(start, start + marker))
                data["provider"] = timed(lambda: cargo("provider", "build", True))
                data["stage"] = timed(stage)
            data["relink"] = timed(lambda: cargo(key, "build", True))
            data["total"] = round(sum(data.values()), 3)
            probe(key)
            if i:
                print(json.dumps([fixture, i, key, data]), flush=True)
    main.write_text(source)
    implementation.write_text(provider_source)


with tempfile.TemporaryDirectory() as d:
    staging = Path(d)
    run("setup")
    if os.getenv("ONLY_SETUP"):
        raise SystemExit
    heavy_fixture()
    run("native")
