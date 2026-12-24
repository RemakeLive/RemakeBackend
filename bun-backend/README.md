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
bash verify.sh >evidence/proof.txt 2>&1
bun test >evidence/bun.txt 2>&1
bun routes.ts >evidence/hono.json
python3 inventory.py
```

The negative proof must exit 4. Inspect its diagnostic in evidence/control.json. The Python script requires Python 3.11+ and the saved reference logs. It checks the frozen case list against the Cargo listing, maps same-name tests with source locations, and matches Hono method and path registrations. Review fixture equivalence manually when changing a test. Preserve the evidence for the tested revision separately when recording new results.

For the matched benchmark use `COLD=1 python3 bench/run.py` or omit COLD with populated caches. It needs Cargo, Bun, loopback port 39418, and a writable temporary directory. BENCH_ROOT selects its parent. Only the benchmark builds Rust. Run it in isolation.
