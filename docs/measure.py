"""Warm, matched local iterations against the durable prototype. Run from repo root."""

import contextlib
import pathlib
import statistics
import subprocess
import tempfile
import time

baseline = "3f4b3539934e73680d0fece4fa73252b942919c4"
case = """
#[test]
fn matched_preferences() {
    for theme in ["light", "dark", "system", "pink"] {
        let doc = serde_json::json!({"schema":"preferences/v1","theme":theme,"reduced_motion":true});
        assert_eq!(serde_json::from_value::<minimal_cloud::Document>(doc).is_ok(), theme!="pink");
    }
}
"""
samples = {}
with contextlib.ExitStack() as cleanup:
    folders = {}
    for name in ("durable", "current"):
        folder = pathlib.Path(
            cleanup.enter_context(tempfile.TemporaryDirectory(dir="."))
        ).resolve()
        folders[name] = folder
        for src in (
            "Cargo.toml",
            "Cargo.lock",
            "src/main.rs",
            "src/lib.rs",
            "src/catalog.rs",
            "src/storage.rs",
        ):
            dest = folder / src
            dest.parent.mkdir(exist_ok=True)
            if name == "durable":
                dest.write_bytes(
                    subprocess.check_output(
                        ["git", "show", baseline + ":minimal/" + src]
                    )
                )
            else:
                dest.write_bytes((pathlib.Path("minimal") / src).read_bytes())
        (folder / "tests").mkdir()
        (folder / "tests/paired.rs").write_text(case)
    for iteration in range(6):
        for name in list(folders)[:: 1 if iteration % 2 == 0 else -1]:
            folder = folders[name]
            for task in ("check", "test"):
                with (folder / "tests/paired.rs").open("a") as f:
                    f.write(f"// {iteration} {task}\n")
                cmd = ["cargo", task, "--locked", "--offline", "--test", "paired"]
                print(name, *cmd, flush=True)
                start = time.perf_counter_ns()
                subprocess.run(cmd, check=True, cwd=folder)
                ms = (time.perf_counter_ns() - start) / 1e6
                print(name, task, iteration, f"{ms:.3f} ms", flush=True)
                if iteration:
                    samples.setdefault((name, task), []).append(ms)
for key, values in samples.items():
    print(*key, "median ms", round(statistics.median(values), 3))
