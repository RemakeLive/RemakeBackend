"""Capture only Cloud DDL from an empty migrated reference fixture, never data or auth."""

import sqlite3, sys, re
from pathlib import Path

db = sqlite3.connect(Path(sys.argv[1]).resolve().as_uri() + "?mode=ro", uri=True)
rows = db.execute(
    "SELECT name,sql FROM sqlite_master WHERE substr(name,1,6)='cloud_' AND sql IS NOT NULL ORDER BY rowid"
).fetchall()
assert len(rows) == 92 and db.execute(
    "SELECT count(*) FROM cloud_sqlite_migrations"
).fetchone() == (22,)
out = [
    "-- Fresh Cloud schema from the isolated Rust SQLite reference. Bun owns its migration ledger."
]
for name, sql in rows:
    if name == "cloud_sqlite_migrations":
        continue
    # Follow migrations/20261120000001_plan_team_to_max.sql and the API contract.
    if name == "cloud_account_plan":
        sql = sql.replace("'team'", "'max'")
    assert re.fullmatch("cloud_[a-z0-9_]+", name)
    out.append(
        re.sub(r"^CREATE (UNIQUE INDEX|INDEX|TABLE) ", r"CREATE \1 IF NOT EXISTS ", sql)
        + ";"
    )
out.append(
    "CREATE TABLE IF NOT EXISTS bun_throttle (scope TEXT PRIMARY KEY, started INTEGER NOT NULL, hits INTEGER NOT NULL);"
)
Path("schema.sql").write_text("\n".join(out) + "\n")
