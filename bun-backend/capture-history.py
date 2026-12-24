"""Refresh the offline SQLite DDL fixture from an isolated reference test."""

import subprocess, shutil, tempfile, json, os, re
from pathlib import Path

with tempfile.TemporaryDirectory(dir=os.environ.get("BENCH_ROOT")) as root:
    t = Path(root)
    shutil.copytree("../crates", t / "crates")
    for f in ["Cargo.toml", "Cargo.lock"]:
        shutil.copy("../" + f, t)
    p = t / "crates/cloud-persistence/src/sqlite_driver.rs"
    body = p.read_text()
    tag = "executor.execute_sql(&self.sql, self.arguments).await"
    assert body.count(tag) == 1
    p.write_text(
        body.replace(
            tag,
            """println!("DDL:{}", serde_json::to_string(&self.sql).unwrap());
        """ + tag,
        )
    )
    log = subprocess.check_output(
        [
            "cargo",
            "test",
            "--locked",
            "--offline",
            "-p",
            "cloud-persistence",
            "sqlite_local_runner_is_idempotent_and_exposes_repositories",
            "--",
            "--nocapture",
        ],
        cwd=root,
        text=True,
    )
    assert "1 passed" in log
    names = re.findall(
        r'mark_applied\(pool, "(.*?)"\)', (p.parent / "sqlite_local.rs").read_text()
    )
    steps = []
    statements = []
    for line in log.splitlines():
        if not line.startswith("DDL:"):
            continue
        sql = json.loads(line[4:])
        if sql.startswith("INSERT INTO cloud_sqlite_migrations"):
            steps.append(dict(name=names[len(steps)], sql=statements))
            statements = []
        elif sql.startswith("CREATE TABLE IF NOT EXISTS cloud_sqlite_migrations"):
            ledger = sql
        else:
            assert sql.startswith(
                (
                    "CREATE ",
                    "ALTER TABLE ",
                    "DROP TABLE IF EXISTS ",
                    "INSERT OR IGNORE INTO cloud_relay_counters",
                )
            ), sql
            statements.append(sql)
    assert len(steps) == len(names) == 22 and not statements
    Path("sqlite-history.json").write_text(
        json.dumps(dict(ledger=ledger, steps=steps), indent=2) + "\n"
    )
