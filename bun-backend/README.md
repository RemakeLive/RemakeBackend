# Experimental Bun backend

Run from this directory with Bun 1.5.0. The [experiment report](REPORT.md) describes the supported subset. Only use disposable accounts and data. The listener accepts HTTP on IPv4 loopback only. It has no production mode.

```bash
bun install --frozen-lockfile
bun run typecheck
bun test
export BUN_DATA_DIR="$(mktemp -d)"
export BUN_BACKEND_SECRET="$(openssl rand -hex 32)"
export PORT=3000
bun run migrate
bun run dev
```

Use `bun start` for a normal server without the development watcher. Keep the directory and secret stable between runs. The service creates experimental.sqlite inside an owner-only directory. Startup refuses unknown or incomplete databases, Railway markers and DATABASE_URL. Never point this service at a Rust database. ADMIN_DIST_DIR can point to a trusted built admin bundle containing index.html and assets/. Dashboard features requiring unavailable routes will fail. The original desktop web files are served, but native handoff is unavailable.

Use the same origin on every write. The integration test shows registration, cookie handling, epoch-aware PUT, independent document review, and shutdown. To run it separately use `bun test integration.test.ts`. No Rust tools or server are needed to run Bun. The existing Rust SDK and developer tools stay in the repository for comparison. Their default commands still target Rust.

## Proofs and evidence

The generated module is checked in. For regeneration follow the [official quickstart](https://github.com/cleverlang/cleverlang/blob/main/docs/book/01-quickstart.md), inspect the installer, use CLEVER_VERSION=0.4.2 and verify the archive against its SHA-256 sidecar. With the official shims on PATH run the following.

```bash
# Configure BUN_PG_FIXTURE as below and put matching PostgreSQL tools on PATH.
export BUN_PG_DRILL=1
bash verify.sh >evidence/proof.txt 2>&1
bun test >evidence/bun.txt 2>&1
bun routes.ts >evidence/hono.json
bun routes.ts pg >evidence/hono-pg.json
python3 inventory.py
```

The negative proof must exit 4. Inspect its diagnostic in evidence/control.json. The Python script requires Python 3.11+ and the saved reference logs. It checks the frozen case list against the Cargo listing, maps same-name tests with source locations, and matches Hono method and path registrations. Review fixture equivalence manually when changing a test. Preserve the evidence for the tested revision separately when recording new results.

For the matched benchmark use `COLD=1 python3 bench/run.py` or omit COLD with populated caches. It needs Cargo, Bun, loopback port 39418, and a writable temporary directory. BENCH_ROOT selects its parent. Only the benchmark builds Rust. Run it in isolation.

## Disposable PostgreSQL and local tools

For the PostgreSQL process use BUN_TEST_DATABASE_URL instead of BUN_DATA_DIR. Provide a new database on 127.0.0.1 with an explicit port, a dedicated username and password and a lowercase database name starting with bun_test_. Query parameters are refused. This path is for local tests only. The process applies the repository migrations plus separate Better Auth tables. Use the same startup commands shown above. No remote connection, production TLS configuration or migration of Rust user identities is supported.

For the full test matrix, supply BUN_PG_FIXTURE through your local fixture environment with the same URL restrictions and a dedicated disposable role able to create databases. The fixture tests create and drop randomly named databases. Without PostgreSQL, 20 tests from the full run are omitted. Enable the additional archive test with BUN_PG_DRILL=1 and matching pg_dump and pg_restore on PATH. It restores only its own archive to a new local database. Use both variables when regenerating the matrix. The drill was tested on PostgreSQL 17.12.

For historical SQLite verification, run `python3 capture-history.py` with the locked Rust dependencies cached and BENCH_ROOT set to a writable scratch directory. It instruments a temporary reference copy. Use `bun compare-history.ts /path/to/fresh-reference.db` with a disposable Rust-generated fixture. This comparison does not migrate accounts.

`bun dev.ts --json test --unit` runs the Bun suite and writes a local result. `bun dev.ts --json report` reads the result. Use `bun dev.ts env` for build diagnostics and `bun dev.ts db health` with BUN_PG_FIXTURE for a local SQL and pgrust identity check. Ordinary PostgreSQL fails that identity check. See dev.ts for changes, setup, doctor, db status and clean scope. The CLI does not install a database or replace the Rust toolchain. Use client.ts for workspace and anonymous catalog reads and selections.ts for cookie-based legacy edits. These clients accept loopback origins only.

## Offline SQLite drill

Stop all writers first. Use trusted synthetic files only. With BUN_DATA_DIR from the example above and an already migrated database, run the following from bun-backend.

```bash
drill="$(mktemp -d)"
mkdir -m 700 "$drill/source" "$drill/target" "$drill/new"
bun offline.ts backup-local "sqlite:$BUN_DATA_DIR/experimental.sqlite" "$drill/source" "$drill/backup"
bun offline.ts verify-local-backup "$drill/backup"
bun offline.ts restore-local "sqlite:$drill/new/experimental.sqlite" "$drill/target" "$drill/backup"
```

Use the real synthetic object directory in place of the empty source if the database has references. An existing restore database is refused. Failed copies may leave unpublished files. Use new empty targets for a retry. Integrity checks do not authenticate a backup. The lock is shared by Bun volume users only. Keep this drill separate from Rust volumes. See offline.test.ts for a fixture with a referenced object.

## Workspace benchmark

With populated caches for both locked projects, including Cargo's Linux workspace dependencies, run `CARGO_PROFILE_DEV_DEBUG=0 CARGO_BUILD_JOBS=5 python3 bench/workspace/run.py`. Use an isolated Linux host with free loopback port 39419. Both dependency setup steps run offline. The harness copies the SDK sources into temporary projects and removes each project after its run. Bun watch restarts the process.
