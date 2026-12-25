# Verifying a local build

Start in a full checkout on Linux with the [build prerequisites](../README.md), rustfmt, Clippy and Python venv support. Use synthetic inputs and private temporary directories only. The server tests use disposable credentials and loopback ports.

```sh
python3 -m venv .venv
. .venv/bin/activate
python3 -m pip install -r minimal/tests/requirements.txt
make check
python3 docs/audit.py
```

[Build output](evidence/build.log) records a fresh target with cached packages and Rust 1.101.0. The default lane includes one Rust unit test, a schema regeneration and example check, ten [process tests](evidence/entry.log), formatting, Clippy and a dependency check. The [graph](evidence/core.graph) counts 65 distinct normal/build package versions including the root. Ten direct dependencies cover HTTP and runtime (axum, tokio), JSON and schema (serde, serde_json, schemars), storage (rusqlite), verification and encoding (ring, subtle, hex), and version parsing (semver).

The process tests cover five document types, owner isolation, stale writes and deletion, competing processes, abrupt termination during a transaction, restart, backup validation and reviewed catalog changes. They exercise the actual executable. A process kill does not simulate disk loss. The audit reads **saved** observations. It checks success and unauthenticated responses for all seven operations, scans the graph and checks the [system call trace](evidence/entry.trace) for outbound connections and additional processes. This measures exercised paths only. To collect fresh evidence after building, run the following with strace installed.

```sh
(cd minimal && strace -f -qq -e trace=execve,execveat,clone,clone3,fork,vfork,socket,connect,bind,listen,accept4 -o ../docs/evidence/entry.trace python3 tests/entry.py > ../docs/evidence/entry.log 2>&1)
(cd minimal && cargo tree --locked -e normal,build --prefix none | cut -d' ' -f1,2 | sort -u > ../docs/evidence/core.graph)
make provider-test > docs/evidence/provider.log 2>&1
python3 docs/audit.py
```

The [provider lane](evidence/provider.log) requires separate Git dependencies and runs one signed synthetic lifecycle. See [extensions](extensions.md). The default build and check never install a provider.

## Desktop SDK

[TikTools-app #529](https://github.com/RemakeLive/TikTools-app/pull/529) has its own workspace and Git dependencies. The [SDK log](evidence/sdk.log) records three unit checks and one loopback round trip at app commit 7dc733b6f18a898a2529296e01c9f1fca1c74806. The same round trip also passed with the standalone binary. The script checks the literal backend commit, so use a separate clean detached checkout at its pin. From the pinned app checkout run the following with the path to that backend.

```sh
bash crates/tiktools-minimal-cloud/tests/local.sh /path/to/backend-at-86e45f7bb92e06cf753efcf83daf2a72ac7b34e9
```

Server source, manifest, lockfile, OpenAPI and schema match that pin. This checks the opt-in client only. Existing account, synchronization, installer and UI paths have no cutover test.

## Matched feedback

Compare the durable prototype 3f4b353 with the standalone server on one VM. Use warm caches, alternating order and one discarded warmup per arm. Times are median wall milliseconds.

| Task | Samples per arm | Prototype | Standalone |
|---|---:|---:|---:|
| Edited preferences test, cargo check | 5 | 73.515 | 75.441 |
| Edited preferences test, cargo test | 5 | 172.561 | 159.915 |
| Two fresh stores, write, list, export, restore, re-export and shutdown | 10 | 27.959 | 25.794 |

The [iteration log](evidence/iterations.log) measures the same test-only edit. The [workflow log](evidence/workflow.log) includes process startup and compares exported envelopes for equality. VM contention and filesystem caching can dominate these differences. No speedup or legacy feature parity is inferred. The previous 470 IDs and older measurements are historical evidence in the [combined checkout](https://github.com/RemakeLive/RemakeBackend/tree/86e45f7bb92e06cf753efcf83daf2a72ac7b34e9/docs/minimal).

```sh
make build
python3 docs/measure.py
prior=$(mktemp -d)
git archive 3f4b353 minimal/Cargo.toml minimal/Cargo.lock minimal/src | tar -x -C "$prior"
cargo build --locked --offline --manifest-path "$prior/minimal/Cargo.toml"
python3 docs/workflow.py "$prior/minimal/target/debug/minimal-cloud" minimal/target/debug/minimal-cloud
```
