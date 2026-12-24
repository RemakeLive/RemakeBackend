"""Run in bun-backend. Isolate project output, set COLD=1 for fresh package caches."""

from pathlib import Path
import time, subprocess as sp, shutil, json, tempfile, http.client as http, statistics as st, os

png = bytes.fromhex(
    "89504e470d0a1a0a0000000d494844520000004000000020080600000000000000"
)


def clock():
    return time.perf_counter_ns() / 1e6


def run(lang, i):
    rust = lang == "rust"
    with tempfile.TemporaryDirectory(dir=os.environ.get("BENCH_ROOT")) as t:
        root = Path(t).resolve()
        env = os.environ.copy()
        if os.getenv("COLD"):
            env.update(
                CARGO_HOME=str(root / "cargo"),
                BUN_INSTALL_CACHE_DIR=str(root / "bun-cache"),
            )
        src = root / ("src" if rust else ".")
        src.mkdir(exist_ok=True)

        def timed(cmd):
            start = clock()
            if os.getenv("COLD") and "fetch" in cmd:
                cmd = cmd.replace("--offline", "")
            if os.getenv("COLD") and "install" in cmd:
                cmd = cmd.replace("--offline", "")
            out = sp.run(cmd.split(), cwd=t, capture_output=True, env=env)
            if out.returncode:
                raise Exception(out.stderr[-1600:])
            if "test" in cmd:
                assert (
                    b"1 pass" if "accepts_png" in cmd else b"4 pass"
                ) in out.stdout + out.stderr
            return clock() - start

        if rust:
            shutil.copy("../crates/cloud-api/src/media.rs", src)
            shutil.copy("bench/src/main.rs", src)
            for name in ["Cargo.toml", "Cargo.lock"]:
                shutil.copy("bench/" + name, root)
            build = "cargo build --offline --locked"
            tests = "cargo test --offline --locked"
            serve = ["target/debug/media-bench"]
            file = src / "media.rs"
            install = "cargo fetch --offline --locked"
        else:
            for name in ["media.ts", "media.test.ts", "bench/entry.ts"]:
                shutil.copy(name, src)
            for name in ["package.json", "bun.lock"]:
                shutil.copy("bench/" + name, root)
            install = "bun install --frozen-lockfile --offline"
            build = "bun build entry.ts --target=bun --outdir=dist"
            tests = "bun test"
            serve = ["bun", "--watch", "entry.ts"]
            file = src / "media.ts"
        data = dict(
            pair=i,
            runtime=lang,
            install=timed(install),
            build=timed(build),
            unchangedBuild=timed(build),
            firstTests=timed(tests),
            unchangedTests=timed(tests),
        )

        def edit():
            source = file.read_text()
            file.write_text(
                source.replace("4096", "4095")
                if "4096" in source
                else source.replace("4095", "4096")
            )
            time.sleep(0.002)

        edit()
        data["changedFocus"] = timed(
            tests + " accepts_png" if rust else tests + " -t accepts_png"
        )
        edit()
        data["changedFull"] = timed(tests)

        def start():
            return sp.Popen(serve, cwd=t, stdout=sp.DEVNULL)

        def request(c, data):
            c.request("POST", "/", data)
            r = c.getresponse()
            body = r.read()
            if r.status == 200:
                assert json.loads(body) == ["image/png", 64, 32]
            return r.status

        def ready(status):
            end = clock() + 15000
            while clock() < end:
                try:
                    c = http.HTTPConnection("127.0.0.1", 39418, timeout=1)
                    if request(c, png) == status:
                        return
                except OSError:
                    pass
                finally:
                    c.close()
                time.sleep(0.003)
            raise TimeoutError()

        if rust:
            timed(build)
        now = clock()
        p = start()
        try:
            ready(200)
            data["ready"] = clock() - now
            c = http.HTTPConnection("127.0.0.1", 39418, timeout=2)
            samples = []
            for j in range(550):
                now = clock()
                assert request(c, png) == 200
                if j >= 50:
                    samples.append(clock() - now)
            c.close()
            data.update(
                httpMedian=st.median(samples),
                httpP95=sorted(samples)[474],
                rssKiB=int(
                    Path("/proc/%d/status" % p.pid)
                    .read_text()
                    .split("VmRSS:")[1]
                    .split()[0]
                ),
            )
            source = file.read_text()
            assert "4096" in source
            now = clock()
            file.write_text(source.replace("4096", "63"))
            if rust:
                p.terminate()
                p.wait()
                timed(build)
                p = start()
            ready(400)
            data["editReady"] = clock() - now
        finally:
            p.terminate()
            p.wait(timeout=5)
        print(json.dumps(data), flush=True)


for i in range(1, 4):
    for lang in ["bun", "rust"] if i % 2 else ["rust", "bun"]:
        run(lang, i)
