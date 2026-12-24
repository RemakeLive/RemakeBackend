from pathlib import Path
import os, subprocess as sp, tempfile, shutil, json, statistics as st, http.client as http, time


def clock():
    return time.perf_counter_ns() / 1e6


def run(lang, i):
    rust = lang == "rust"
    with tempfile.TemporaryDirectory(dir=os.getenv("BENCH_ROOT")) as t:
        root = Path(t).resolve()
        (root / "data").mkdir(mode=0o700)

        def timed(cmd):
            start = clock()
            p = sp.run(cmd.split(), cwd=root, capture_output=True)
            if p.returncode:
                raise RuntimeError(p.stderr[-1800:])
            if "test" in cmd.split():
                assert (
                    b"1 pass" if "restart" in cmd else b"4 pass"
                ) in p.stderr + p.stdout
            return clock() - start

        if rust:
            shutil.copytree("../crates", root / "crates")
            for file in ["Cargo.toml", "Cargo.lock"]:
                shutil.copy("../" + file, root)
            file = root / "crates/cloud-client/examples/persisted.rs"
            file.parent.mkdir(exist_ok=True)
            shutil.copy("bench/workspace/persisted.rs", file)
            install = "cargo fetch --offline --locked --target x86_64-unknown-linux-gnu"
            build = "cargo build --locked --offline -p cloud-client --example persisted"
            tests = build.replace("build", "test")
            binary = "target/debug/examples/persisted"
            serve = [binary, "serve"]
        else:
            for f in [
                "client-state.ts",
                "contracts.ts",
                "client-store.ts",
                "portable.ts",
                "wire.ts",
                "rules.mjs",
            ]:
                shutil.copy(f, root)
            file = root / "persisted.ts"
            shutil.copy("bench/workspace/persisted.ts.in", file)
            shutil.copy("bench/workspace/suite.ts.in", root / "suite.test.ts")
            for f in ["package.json", "bun.lock"]:
                shutil.copy("bench/workspace/" + f, root)
            install = "bun install --offline --frozen-lockfile"
            build = "bun build persisted.ts --target=bun --outdir=dist"
            tests = "bun test"
            binary = "bun persisted.ts"
            serve = ["bun", "--watch", "persisted.ts", "serve"]
        data = dict(
            runtime=lang,
            pair=i,
            setup=timed(install),
            build=timed(build),
            unchangedBuild=timed(build),
            seed=timed(binary + " seed"),
            reopen=timed(binary + " check"),
            firstTests=timed(tests),
            unchangedTests=timed(tests),
        )
        source = file.read_text()
        marker = "LIMIT: usize = 16" if rust else "LIMIT=16"
        assert marker in source
        file.write_text(source.replace(marker, marker.replace("16", "17")))
        data["changedFocus"] = timed(tests + (" restart" if rust else " -t restart"))
        file.write_text(source)
        data["changedFull"] = timed(tests)
        if rust:
            timed(build)

        def start():
            return sp.Popen(serve, cwd=root, stdout=sp.DEVNULL)

        def get():
            c = http.HTTPConnection("127.0.0.1", 39419, timeout=2)
            try:
                c.request("GET", "/", headers={"Connection": "close"})
                r = c.getresponse()
                assert r.read() == b"16"
                return r.status
            finally:
                c.close()

        def ready(status):
            end = clock() + 10000
            while clock() < end:
                try:
                    if get() == status:
                        return
                except OSError:
                    pass
                time.sleep(0.003)
            raise TimeoutError()

        now = clock()
        p = start()
        try:
            ready(200)
            data["ready"] = clock() - now
            samples = []
            for j in range(220):
                now = clock()
                assert get() == 200
                if j >= 20:
                    samples.append(clock() - now)
            data.update(
                httpMedian=st.median(samples),
                httpP95=sorted(samples)[189],
                rssKiB=int(
                    Path("/proc/%d/status" % p.pid)
                    .read_text()
                    .split("VmRSS:")[1]
                    .split()[0]
                ),
            )
            now = clock()
            file.write_text(source.replace(marker, marker.replace("16", "15")))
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
    for lang in (["rust", "bun"] if i % 2 else ["bun", "rust"]):
        run(lang, i)
