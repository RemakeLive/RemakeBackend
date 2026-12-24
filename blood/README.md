# RemakeBackend in standalone Blood

**Full migration is blocked.** This branch runs a native offline subset. The executable uses Blood and its standard library plus the pinned first-party semver package. It has no Rust dependency, FFI adapter, interpreter, sidecar or HTTP listener. It reads one synthetic JSON request from standard input, writes one response and exits. There is no deployment target.

The earlier hybrid was removed from the working tree. All ten Rust workspace members, Cargo files, original tests, database migrations and deployment configuration match [the original master commit](https://github.com/RemakeLive/RemakeBackend/tree/cfa05cee6e5b82bd93f90935e144b9b9f36123bb). They remain available as a reference. The Blood package can be copied to an empty directory without them.

## Build and run

Use the [official Blood 0.0.22 release](https://github.com/anomalyco/blood/releases/tag/v0.0.22), [tagged installer](https://github.com/anomalyco/blood/blob/v0.0.22/tools/install/install.sh), and Clang 16 or later. For the tested Linux x86-64 installation the tarball SHA-256 was `f2189452575967f00d754e8a9c67dc6a915f9d8e8110b65514dcf52547e20b7b`, checked against the release's SHA256SUMS.txt and asset digest. Used the installer with --version 0.0.22, --archive and --checksums. This verifies consistency with the release. The [package lock](package.lock) pins Blood's semver source and content hash.

```sh
cd blood
blood pkg fetch
blood check
BLOOD_NO_VERDICT_CACHE=1 blood test --engine native
echo '{"op":"list","limit":2}' | blood run
blood build remake.main --release -o remake
echo '{"op":"summaries"}' | ./remake
echo '{"op":"get","kind":"profile","id":"profile-1"}' | ./remake
echo '{"op":"resolve","items":[{"kind":"overlay","id":"overlay-1"},{"kind":"plugin","id":"missing"}]}' | ./remake
echo '{"op":"equivalent","values":[{"n":1e18},{"n":1000000000000000000}]}' | ./remake
echo '{"op":"selections","changes":[{"key":"tts","action":"stage","value":{"schemaVersion":1,"pluginId":"tts","version":"1.0.0","enabled":true}}]}' | ./remake
```

Use synthetic input only, up to 16 KiB per invocation. Invalid JSON and unknown fields yield invalidRequest. An input exceeding the read limit can fail at the I/O boundary. Unsupported operations return unsupportedOperation. Domain errors appear in JSON. Each request is stateless and the only capability granted to the program is Stdio. No external client access, service readiness endpoint, production account data, credentials or local database are involved.

## Implemented behavior

| Operations | Actual port | Limits |
|---|---|---|
| list, get, resolve | Mixed plugin, profile, template and overlay projections, target/any filtering, ASCII-insensitive text matching, ranked keyset pagination, generation expiry and query binding, batch references with missing identities | Plain JSON cursor, synthetic IDs, one display manifest per plugin, maximum 50 per page or resolution. Search uses the selected localized summary. No user library, signed paths or installation decisions. |
| releases, versions, summaries | Descending total SemVer order with build metadata and stable ties, ASCII version/target order, latest stable by plugin, invalid release handling | Input describes display samples only. No publisher/key status, yanks, advisories, hashes or install references. Summaries and ASCII pages over 50 items return fixtureTooLarge. No SQL or wire continuation protocol for these operations. |
| present, assetLabel, overlayTitle | Unicode trimming and clipping, display categories, authors, dependencies, homepage display checks, label and title bounds. Overlay cards derive a display kind. | No package verification, script compilation or media handling. |
| variable, equivalent | Variable key/type/size rules and recursive JSON comparison by exact decimal digits and exponent, including nested arrays and objects | No sync write, general document admission or secret screening. Decimal exponents beyond ±1,000,000 are outside the model. Use unique JSON object keys. |
| selections | Local plugin-selection snapshot validation, staging updates and deletes, monotonic remote observations, matching-edit resolution, explicit conflicts, rebase and discard | An ordered list of synthetic events, with optional initial snapshot. No account, credential store, durable writes, cloud transport or broader workspace sync. |

The built-in [sample](sample.blood) is used when data is absent. To replace it, supply a data object with generation (optional), plugins and documents arrays. The [models](catalog.blood) give their fields. IDs must be unique within kind. A previewVersion is a display value and conveys no trust or permission. [CLI transcripts](results/cli.json) show all 12 operations plus rejected requests. The client state model and event shapes are in [selections.blood](selections.blood).

## Verification and scope

* [Native log](results/native.log) captures an isolated build from just *.blood and package.lock with neither cargo nor rustc on PATH. Blood 0.0.22 (#22a8a91f, store #97d9c993), Debian 13.7, x86-64 Linux 6.18.64, Clang/LLVM 19.1.7. Release binary 596,784 bytes. ldd listed libc and the Linux loader. The executable was run only on Linux x86-64. No other runtime target has been verified for this program.
* 28/28 native tests passed with verdict caching disabled in both dev and release. [verify.py](verify.py) executed 20 requests from an empty directory with an empty environment. Responses matched across dev, release and the independently built release. The script checks shared fields against [captured synthetic Rust catalog responses](results/catalog.json) for six versions, including prerelease ordering and stable selection. Omitted fields are not counted as equivalent.
* [Source inventory](results/modules.csv) covers all 510 tracked paths at the base commit, including 248 Rust files and inline module names. 16 files have partial counterparts or model overlap. This is a scope map, not line coverage. Zero entire crates, HTTP endpoints or production workflows are certified equivalent. The [normal dependency tree](results/dependencies.txt) shows the Rust dependency closure, including Git-pinned components.
* [Test inventory](results/tests.csv) records all 470 default Cargo cases. The untouched Rust workspace rerun passed 342 with 128 ignored and zero failed. 18 same-named cases have Blood adaptations, with smaller assertions in some cases. The other 452 have no named Blood counterpart. Ten more Blood tests exercise the offline behavior. [Additional inventory](results/other-tests.csv) lists five feature-gated Rust tests and 81 UI, Node and Python test cases outside default Cargo. These were not ported or executed for the standalone run. The vendor submodule is inventoried as a pin.
* Rerun the standalone checks with `python3 verify.py ./remake` after the build. Regenerate the inventory with `python3 inventory.py /path/to/cargo-test.log` from this folder using the combined stdout/stderr from `cargo test --workspace --offline --locked --no-fail-fast` at the root, with the pinned widget toolchain installed as in CI. The inventory parser uses Cargo 1.100.0's Linux output paths.

## Timing

On this four-CPU, 16 GiB VM the [raw measurements](results/times.csv) cover five iterations, alternating the order of the two focused test commands. Run `python3 -u measure.py` from this directory after fetching dependencies for both reference and experiment. The Python scripts are research tools only.

| Phase | Median | Range |
|---|---:|---:|
| Blood fresh project dev build | 1.600 s | 1.427–1.789 s |
| Blood unchanged build | 7.17 ms | 6.70–7.62 ms |
| Blood native process to one local reply | 1.22 ms | 1.11–1.45 ms |
| Blood locale source edit to changed reply | 308 ms | 260–500 ms |
| Blood CLI, 18 focused adapted tests | 290 ms | 281–300 ms |
| Cargo workspace CLI, 18 corresponding Rust tests | 1.943 s | 1.875–2.301 s |

Each project build used a new temporary source copy after package fetch. Warm builds reused the project cache. The edit changes the preferred locale from en to fr and checks that the rebuilt binary changes its answer from Portrait to Mobile. The focused tests run with warm artifacts and fresh verdicts. Cargo starts multiple test harnesses across the workspace while Blood tests one package. These timings include tool and process overhead. No compiler install time is included.

For context the [earlier Rust-only observations](results/rust-builds.csv) on this VM recorded a 163.53 s empty-target offline cloud-api build, 29.17 s median package rebuild, 307 ms unchanged build and 3.77 s edit to HTTP liveness. The workloads differ radically. A small CLI returning fixture data cannot establish a faster backend, lower request latency or production throughput. No full-service performance ratio is available.

## Why full parity is blocked

The original server uses Axum, Tokio, Hyper and Tower with authenticated extractors, session and origin checks, streaming bodies, relay sockets, request limits, cancellation and shutdown. [Blood HTTP](https://github.com/anomalyco/blood/tree/v0.0.22/pkg/http) has routing and streaming facilities. Earlier native upstream tests exercised chunked input and SSE frames. They establish neither middleware parity nor transport safety. The [compiler project](https://github.com/anomalyco/blood/blob/v0.0.22/README.md) warns about ownership gaps and unaudited cryptography and TLS. Its WebSocket handshake also uses that stack. No sensitive control, access decision, TLS or signing path has been reimplemented, faked as successful or exposed.

[Blood SQL](https://github.com/anomalyco/blood/tree/v0.0.22/pkg/sql) and [PostgreSQL](https://github.com/anomalyco/blood/tree/v0.0.22/pkg/pg) libraries exist. Earlier smoke tests covered in-memory CRUD and simulated transactions. PostgreSQL authentication and optional TLS also rely on unaudited components. Those tests cannot establish Better Auth adapter behavior, SQLx/SeaORM transaction boundaries, locks, the 47 migration files, SQLite/libSQL remote behavior or atomic publication and recovery. The pinned Rust SDK, plugin verification, review workers, scanners, object storage and remote peer lifecycle need independent replacements and integration tests. Other ordinary application features remain unported as identified in the inventory. This is an engineering and trust-boundary limitation of this experiment, not a claim that the language can never implement those features.
