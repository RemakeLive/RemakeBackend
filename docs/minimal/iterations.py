"""Run from repository root after warming dependencies. Never edit tracked source."""
import pathlib
import statistics
import subprocess
import time
import tempfile
import contextlib

CASES = {
    "cloud-contracts": ("crates/cloud-contracts", '''
    let doc = serde_json::json!({"schemaVersion":1,"theme":theme,"reducedMotion":true});
    cloud_contracts::portable::validate("preferences","desktop",&doc)
'''),
    "minimal-cloud": ("minimal", '''
    let doc = serde_json::json!({"schema":"preferences/v1","theme":theme,"reduced_motion":true});
    serde_json::from_value::<minimal_cloud::Document>(doc).is_ok()
''')
}
TEST = '''
#[test]
fn matched_preferences(){
    for theme in ["light","dark","system"] { assert!(valid(theme)); }
    assert!(!valid("pink"));
}
'''
times = {}
with contextlib.ExitStack() as cleanup:
    baseline = pathlib.Path(cleanup.enter_context(tempfile.TemporaryDirectory(dir="."))).resolve()
    for file in ("Cargo.toml", "Cargo.lock", "src/main.rs", "src/lib.rs", "src/catalog.rs"):
        dest = baseline / file
        dest.parent.mkdir(exist_ok=True)
        dest.write_bytes(subprocess.check_output(["git", "show", "c6f7d891ee3c67efce009dd3b860b626e731583c:minimal/" + file]))
    CASES["memory"] = (baseline, CASES["minimal-cloud"][1])
    for name, (folder, code) in CASES.items():
        path = pathlib.Path(folder, "tests/paired_preferences.rs")
        path.parent.mkdir(exist_ok=True)
        with path.open("x") as f:
            cleanup.callback(path.unlink)
            f.write("fn valid(theme:&str)->bool{" + code + "}\n" + TEST)
    for n in range(6):
        for name in list(CASES)[::1 if n%2 == 0 else -1]:
            folder = CASES[name][0]
            for task in ("check", "test"):
                with pathlib.Path(folder, "tests/paired_preferences.rs").open("a") as f:
                    f.write(f"// {task} {n}\n")
                package = "minimal-cloud" if name == "memory" else name
                cmd = ["cargo", task, "--locked", "--offline", "-p", package, "--test", "paired_preferences"]
                print(folder, *cmd, flush=True)
                start = time.perf_counter_ns()
                subprocess.run(cmd, cwd=folder, check=True)
                ms = (time.perf_counter_ns()-start)/1e6
                print(name, task, n, f"{ms:.3f} ms", flush=True)
                if n:
                    times.setdefault((name, task), []).append(ms)
for key, values in times.items():
    print(*key, "median ms", round(statistics.median(values),3))
