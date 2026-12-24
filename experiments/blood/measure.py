"""Run from repository root with Rust and Blood on PATH, no live services."""
import csv
import json
import os
from pathlib import Path
import secrets
import socket
import sqlite3
import subprocess
import shutil
import sys
import tempfile
import time
import urllib.request

API = Path("crates/cloud-api")
BINARY = Path("target/debug/cloud-api")
VERSIONS = ["1.0.0", "1.0.0+02", "1.0.0+10", "1.9.0", "1.10.0", "2.0.0-alpha"]
ROUTES = ["v2/catalog/plugins", "v2/catalog/plugin-summaries", "v3/catalog/items?kind=plugin"]


def fixture(root, binary=BINARY):
    path = root / "local.db"
    path.touch(exist_ok=False)
    with socket.socket() as sock:
        sock.bind(("127.0.0.1", 0))
        address = "127.0.0.1:%d" % sock.getsockname()[1]
    env = dict(PATH=os.environ["PATH"], DATABASE_URL=f"sqlite:{path}",
               APP_ORIGIN="http://localhost:3000", BIND_ADDR=address,
               AUTH_SECRET=secrets.token_hex(32))
    subprocess.run([binary, "migrate"], env=env, check=True, stdout=subprocess.DEVNULL)
    with sqlite3.connect(path) as db:
        db.executescript("""
            PRAGMA foreign_keys=ON;
            INSERT INTO cloud_publishers(id,namespace,status) VALUES('p','sample','approved');
            INSERT INTO cloud_publisher_keys(id,publisher_id,status) VALUES('k','p','approved');
            INSERT INTO cloud_registry_generations(id,generation,status) VALUES('g',1,'active');
        """)
        for i, version in enumerate(VERSIONS):
            key = str(i)
            db.execute("""INSERT INTO cloud_upload_sessions
                VALUES(?,'p','fixture',?,1,?,?,'quarantined','2099-01-01',NULL,'2026-01-01')""",
                       (key, key, '0'*64, key))
            db.execute("""INSERT INTO cloud_plugin_releases
                (id,publisher_id,upload_id,publisher_key_id,plugin_id,version,target,status,requested_by,created_at)
                VALUES(?,'p',?,'k','sample.demo',?,'any','verified','fixture','2026-01-01')""",
                       (key, key, version))
            db.execute("""INSERT INTO cloud_registry_generation_releases
                (generation,plugin_id,version,release_id,sha256,size)
                VALUES(1,'sample.demo',?,?,?,1)""", (version, key, '0'*64))
    return env


def run(env, command, start, reference):
    server = subprocess.Popen(command, env=env, stdout=subprocess.DEVNULL)
    try:
        base = "http://" + env["BIND_ADDR"]
        deadline = time.monotonic() + 300
        while server.poll() is None and time.monotonic() < deadline:
            try:
                with urllib.request.urlopen(base+"/health/live", timeout=2) as r:
                    assert r.status == 200
                break
            except OSError:
                time.sleep(.005)
        else:
            raise RuntimeError("server startup failed")
        elapsed = time.perf_counter() - start
        responses = []
        for route in ROUTES:
            with urllib.request.urlopen(base+"/api/"+route, timeout=5) as r:
                responses.append(json.load(r))
        plugins, summaries, items = [x["items"][0] for x in responses]
        assert [v["version"] for v in plugins["versions"]] == VERSIONS[::-1]
        assert plugins["latestStableVersion"] == summaries["latestStableVersion"] == "1.10.0"
        assert items["releaseRef"]["version"] == "1.10.0"
        if reference:
            assert responses == reference
        else:
            reference.extend(responses)
        return elapsed
    finally:
        server.terminate()
        server.wait(timeout=10)


def timed(args, **kwargs):
    start = time.perf_counter()
    subprocess.run(args, check=True, stdout=subprocess.DEVNULL, **kwargs)
    return time.perf_counter() - start


def benchmark(root, rust_tests, blood_tests):
    """Use temporary checkouts only, including for cold builds and source edits."""
    writer = csv.writer(sys.stdout)
    writer.writerow(["pair", "variant", "phase", "seconds"])
    reference = []
    base = "cfa05cee6e5b82bd93f90935e144b9b9f36123bb"
    for variant, revision in [("rust", base), ("blood", "HEAD")]:
        checkout = root / variant
        checkout.mkdir()
        archive = subprocess.check_output(["git", "archive", revision])
        subprocess.run(["tar", "xf", "-", "-C", checkout], input=archive, check=True)
        if variant == "blood":
            subprocess.run(["blood", "pkg", "fetch"], cwd=checkout/API/"blood", check=True,
                           stdout=subprocess.DEVNULL)
    for pair in range(6):
        for variant in (["rust", "blood"] if pair % 2 == 0 else ["blood", "rust"]):
            checkout = root / variant
            hybrid = variant == "blood"
            build_env = dict(os.environ, REMAKE_BLOOD_CATALOG=str(int(hybrid)),
                             CARGO_TARGET_DIR=str(checkout/"target"))
            opts = dict(cwd=checkout, env=build_env)
            build = ["cargo", "build", "--locked", "--offline", "-p", "cloud-api"]

            def record(label, seconds):
                writer.writerow([pair, variant, label, round(seconds, 6)])
                sys.stdout.flush()

            if pair == 0:
                record("empty_target", timed(build, **opts))
                continue
            subprocess.run(["cargo", "clean", "-p", "cloud-api", "--offline"], check=True, **opts)
            record("app_cold", timed(build, **opts))
            record("warm", timed(build, **opts))
            tests = blood_tests if hybrid else rust_tests
            record("tests", timed([tests, "catalog_v3::", "catalog_pages::",
                                   "sqlite_publication_pipeline_releases_moderate_and_prepare_through_routes"],
                                  cwd=checkout/API, env=build_env))
            if os.environ.get("CLOUD_TEST_DATABASE_URL"):
                record("postgres_catalog", timed([
                    tests, "--ignored",
                    "product_catalog_pins_generations_sorts_semver_and_reports_live_revocations",
                    "v3_catalog_projects_the_active_generation_with_verified_presentation",
                    "ascii_punctuation_key_and_plugin_pages_use_locale_independent_exclusive_cursors",
                    "catalog_lists_published_documents_with_cursors_bound_to_their_query",
                ], cwd=checkout/API, env=build_env))
            with tempfile.TemporaryDirectory(dir=root) as tmp:
                binary = checkout/BINARY
                env = fixture(Path(tmp), binary)
                env["RUST_LOG"] = "error"
                record("launch", run(env, [binary], time.perf_counter(), reference))
                if hybrid:
                    file = checkout/API/"blood/order.blood"
                    old, new = "key[0] == 'e' && key[1] == 'n'", "key[0] == 'f' && key[1] == 'r'"
                else:
                    file = checkout/API/"src/catalog_v3.rs"
                    old, new = 'map.get("en")', 'map.get("fr")'
                source = file.read_text()
                assert source.count(old) == 1
                try:
                    start = time.perf_counter()
                    file.write_text(source.replace(old, new))
                    timed(build, **opts)
                    record("edit_live", run(env, [binary], start, reference))
                finally:
                    file.write_text(source)


if __name__ == "__main__":
    if len(sys.argv) == 1:
        with tempfile.TemporaryDirectory() as tmp:
            env = fixture(Path(tmp))
            print(run(env, [BINARY], time.perf_counter(), []))
    else:
        with tempfile.TemporaryDirectory(dir=Path.cwd().parent) as tmp:
            benchmark(Path(tmp), *[Path(v).resolve() for v in sys.argv[1:]])
