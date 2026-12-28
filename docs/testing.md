# Verify the backend

Follow the [build prerequisites](../README.md). Install rustfmt and Clippy for Rust 1.101.0 and Python venv support. Run from the repository root. Use only synthetic records and disposable, private directories.

```sh
python3 -m venv .venv
. .venv/bin/activate
python3 -m pip install -r minimal/tests/requirements.txt
make check
make hosted-check
python3 docs/audit.py
```

Each build replaces the debug executable. Do not run the builds concurrently in one checkout. The same data suite runs on both drivers. Counts below describe separate lanes and include repeated IDs. The audit reads committed observations. The pinned [original 470 IDs](https://github.com/RemakeLive/RemakeBackend/blob/86e45f7bb92e06cf753efcf83daf2a72ac7b34e9/docs/minimal/evidence/original.tsv) describe a retired product surface.

| Evidence | Scope |
|---|---|
| [SQLite](evidence/sqlite.log) | One Rust unit test, schema and OpenAPI byte checks, ten data process tests, four private profile and CLI tests, including same-config restore with a pinned catalog, fmt, Clippy and dependency check |
| [Hosted libSQL](evidence/hosted.log) | Same tests plus four hosted tests covering Unicode password length, partial provisioning after a simulated storage failure, separate UUIDs, restart, password rejection, session expiry, revocation, throttling, missing auth storage and gateway configuration |
| [Provider](evidence/provider.log) | One opt-in signed synthetic lifecycle using the original provider SDK. Run make provider-test separately with Git access to the SDK and host. |
| [App SDK](evidence/sdk.log) | One actual loopback round trip with [app 7dc733b](https://github.com/RemakeLive/remakelive-studio/tree/7dc733b6f18a898a2529296e01c9f1fca1c74806/crates/tiktools-minimal-cloud) using the previously built local_roundtrip test and preferences example. MINIMAL_CLOUD_BIN pointed at the new SQLite debug executable. This exercises automation. New native profile integration belongs to [#529](https://github.com/RemakeLive/remakelive-studio/pull/529). |
| [Remote adapter fixture](evidence/sqld.log) | An explicit adapter test and a CLI/HTTP test. Both need a separate authenticated loopback daemon. |

The [data suite](../minimal/tests/entry.py) includes stale and concurrent edits, SIGKILL with an active rollback journal, post-commit restart, authenticated export and restore, corruption refusal and catalog withdrawal. Process interruption cannot simulate disk loss. The [mode suite](../minimal/tests/modes.py) uses the actual CLI and listener. Both local and hosted profiles exercise same-ID overlay restore from a signed checkpoint, invalid overlay inputs, stale replay and deletion. The hosted test also checks isolation between two Better Auth users. A pre-write checkpoint preserves identity for hosted recovery. No external services are needed at runtime.

## Runtime observations

The [data trace](evidence/entry.trace) and [session trace](evidence/hosted.trace) cover the [data requests](evidence/entry.log) and [profile requests](evidence/sessions.log). The audit finds success and 401 observations on seven data and three session operations. It distinguishes client worker threads from the Rust processes. All observed connections are loopback, with no server-initiated connections or extra executables. Password hashing can create worker threads. These are observations for file-backed profiles. Remote instances intentionally connect to the operator-configured database.

To regenerate each trace from minimal/ run the following after its respective build. These traces cover only file-backed builds.

```sh
# SQLite
strace -f -qq -e trace=execve,execveat,clone,clone3,fork,vfork,socket,connect,bind,listen,accept4 -o ../docs/evidence/entry.trace python3 tests/entry.py > ../docs/evidence/entry.log 2>&1
# Hosted
strace -f -qq -e trace=execve,execveat,clone,clone3,fork,vfork,socket,connect,bind,listen,accept4 -o ../docs/evidence/hosted.trace python3 tests/modes.py hosted > ../docs/evidence/sessions.log 2>&1
```

## Remote transport scope

Use [sqld 0.24.32](https://github.com/tursodatabase/libsql/releases/tag/libsql-server-v0.24.32) for Linux x86_64. The [runner](../minimal/tests/sqld.py) checks the binary SHA-256 and starts a disposable daemon with an ephemeral Ed25519 verification key, no inherited service settings and a loopback listener. The short-lived JWT and generated inputs travel on stdin. Compile the hosted lane first to cache dependencies.

```sh
make sqld-test SQLD=/absolute/path/to/sqld
```

The [adapter test](../minimal/tests/sqld.rs) uses libsql Builder::new_remote and Better Auth LibSqlDbAdapter::remote against the same local daemon. It applies the reviewed table DDL, creates a synthetic identity, signs in, resolves a session, writes through the real Drizzle transaction, opens a second connection, checks owner isolation, verifies the envelope and catalog, and revokes the session. The local application_id and user_version pragmas resulted in Sqlite3UnsupportedStatement over this transport. The transport fixture omits only file-header pragmas. Remote provisioning stores its binding and version in an instance row.

The [runtime test](../minimal/tests/transport.py) starts another empty, JWT-protected sqld and places a temporary TLS gateway in front of it. A short-lived CA is supplied only to the fixture subprocesses. The unmodified hosted executable must reject the gateway before the CA is trusted. The test enables [remote mode](remote.md) through the actual CLI. It checks pending and interrupted migration, recovery, profile isolation, role separation, concurrent writes, rollback after a simulated storage failure, restart, catalog, token rotation and revocation. The hosted build also runs two endpoint validation tests. No managed Turso endpoint or public application gateway was contacted.

## Cost of the two builds

The previous [65-package graph](evidence/pre-orm.graph) and [build](evidence/pre-orm-build.log) predate Drizzle. The [new SQLite graph](evidence/sqlite.graph) has 114 normal/build package versions including the root. The [hosted graph](evidence/hosted.graph) has 385. Neither contains provider modules. The timings below are from the pre-remote ae14baf iteration. For each make check, sort the first two fields of minimal/target/packages.txt and deduplicate to reproduce the count.

The ORM increased warm feedback time on this VM. The [iteration log](evidence/iterations.log) compares 53169f4 and the new default SQLite build with the same test-only preferences edit. The [workflow log](evidence/workflow.log) exercises two private automation stores, write, list, export, restore, re-export and shutdown. The earlier workflow executable at 86e45f7 has identical Rust source, manifest and lockfile to 53169f4. Each comparison alternates order and discards one warmup per arm. These medians include process startup. They do not measure hosted sign-in latency.

| Task | Samples per arm | Prior ms | SQLite with ORM ms |
|---|---:|---:|---:|
| cargo check | 5 | 92.352 | 185.613 |
| cargo test | 5 | 179.207 | 265.849 |
| Complete local workflow | 10 | 24.493 | 31.641 |

Use a full checkout with cached packages for both revisions.

```sh
make build
python3 docs/measure.py
prior=$(mktemp -d)
git archive 53169f4 minimal/Cargo.toml minimal/Cargo.lock minimal/src | tar -x -C "$prior"
cargo build --locked --offline --manifest-path "$prior/minimal/Cargo.toml"
python3 docs/workflow.py "$prior/minimal/target/debug/minimal-cloud" minimal/target/debug/minimal-cloud
```
