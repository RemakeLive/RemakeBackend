# Warm development and reload measurements

Base [af39b2e](https://github.com/RemakeLive/RemakeBackend/commit/af39b2e06612e41976b15c9b823a23ed993b0cbb),
Linux x86-64, four CPU quota, 16 GiB, Rust 1.100.1, repository dev profile,
ordinary incremental Cargo and cached sources. No Forge, compiler wrapper
or release packaging. The original [setup experiment](../README.md) has
the SDK provenance and trust model.

**No repeatable warm reload improvement here.** The grouped advantage
disappeared with alternating saves. In that second pass the provider
mode was faster in three of six pairs and the median paired difference
was 40 ms slower, under 1% of a roughly 5.7 s loop. Cargo accounted
for about 5 s. For this backend the next measurement worth taking is
how much of that incremental cloud-api build is spent linking.

## What changed in each pair

A is the local default. B selects the existing Prebind mode. Both start
from the same experiment commit. This isolates feature selection from
unrelated source changes. Each cell below is the median of six warm
measurements in milliseconds. Paired differences are computed per
revision before taking their median. Negative values favor B. Six
observations establish the scale on this machine, with substantial
run-to-run variation.

| Fixture and step | Local A | Prebind B | Median B − A | B faster |
|---|---:|---:|---:|---:|
| Setup, no edit | 165.8 | 168.9 | +17.8 | 3/6 |
| Setup, CLI edit | 578.2 | 574.9 | +13.2 | 2/6 |
| Setup, edited test | 610.1 | 591.9 | −17.2 | 3/6 |
| Setup, fresh execution | 21.6 | 51.5 | +30.2 | 0/6 |
| Setup, implementation change | 431.6 | 646.9 | +219.1 | 0/6 |
| Native, no edit | 163.8 | 152.9 | −10.3 | 4/6 |
| Native, CLI edit | 535.1 | 523.7 | −7.8 | 4/6 |
| Native, edited test | 633.6 | 662.7 | +51.2 | 2/6 |
| Native, fresh execution | 22.9 | 74.8 | +51.6 | 0/6 |
| Native, implementation change | 497.4 | 708.1 | +144.4 | 1/6 |

B implementation medians by stage:

| Fixture | Provider rebuild | Stage and verify | Rebuild with updated pin |
|---|---:|---:|---:|
| Setup | 121.2 | 6.9 | 496.8 |
| Native | 166.8 | 19.0 | 481.2 |

The native edit results ranged from a 228 ms saving to a 231 ms
regression within six pairs. Cargo already reused the native library
after consumer edits. The small median difference does not establish a
repeatable warm build win. Implementation changes incur an extra build
and update the pin embedded in the consumer.

## CLI protocol

[measure.py](measure.py) edits disposable copies only. It alternates AB
and BA, using separate targets and source trees. Each phase has an
untimed warm revision. One preliminary setup pass coincided with
warming the backend and was discarded in full. The native measurements
and the repeated setup measurements ran serially without that build.

* Edit changes a literal in the CLI's setup status message and runs
  `cargo build --locked --offline -p devtools`. B appends
  `--no-default-features --features prebind-setup`. Noop immediately
  repeats the build. Neither command executes the provider.
* Test measures the first test-profile rebuild plus execution after the
  same edit. Use the same options with `cargo test` and append
  `--test cli setup_creates_the_config_and_the_gitignore_entry_once -- --exact`.
  The integration test invokes setup twice. Only the first invocation
  needs the template. Standalone setup separately runs
  `remake-dev setup --json` in a fresh directory, checks the creation
  count and confirms the SHA-256 of the original 447 bytes.
* Implementation changes add a revision-specific black-box marker
  inside the rendering function while keeping its result identical.
  A rebuilds the CLI. B changes only the provider source and runs
  `cargo build --offline --locked --manifest-path experiments/setup-provider/Cargo.toml`.
  It hashes, copies to a private digest-named file, verifies that copy,
  then rebuilds the unchanged CLI with the new compile-time
  `REMAKE_SETUP_SHA256`. The implementation total sums these phases
  per observation. A separate setup check follows outside the total.
  This repository has no provider packaging step beyond local staging.
  No archive, upload or download time is assumed.
* Native adds a controlled workload to exactly the same render function
  on each side. It uses the backend's libsql-rusqlite 0.10.0 and native
  libsql-ffi 0.10.0 in a disposable fixture only. It opens an in-memory
  database, runs a recursive CTE to sum integers 1 through 1,000, checks
  500500, then emits the original template. It has no credentials,
  external database, customer data or filesystem input. It measures
  incremental linking with an additional native dependency. Real SQL
  persistence, authentication, transactions and network service
  behavior are outside the fixture.
* Measured builds rejected Cargo logs reporting compilation of anything
  except devtools or setup-provider. Both sides reused the native build
  cache. B reuses the executable across consumer edits. It launches one
  new process on each fresh setup, verifies the executable, binds the
  contract and reaps the process. No long-lived service is used.
  Earlier direct measurements for the ordinary template gave 24.30 ms
  median verify/spawn/bind, 44.87 µs per render/check when deliberately
  reusing the process and 5.09 ms cleanup. The setup execution row includes
  CLI work and process lifecycle. It is separate from compilation.

## Backend watcher

[reload.py](reload.py) drives the actual Rust/Axum watcher via
`cargo remake dev --no-db` against disposable loopback PostgreSQL 17.12.
The flag leaves database lifecycle with the harness. Migrations remain
enabled. Each arm has its own outer devtools target. The same already
warm cloud-api target is used for both. The watcher invokes
`cargo build -p cloud-api --message-format=json-render-diagnostics`,
stops the prior server after a successful build, runs migrations and
starts a new child. This is a rebuild and restart, with no Bun/Hono
runtime, browser HMR, Vite or UI in the measurement.

Each edit changes only the listener log literal to include the mode and
revision. The harness starts timing at the source write and waits for
the new process to log the corresponding marker and return HTTP 200
from /health/live. It excludes initial launch and warm revision zero.
It runs A1–3, B1–6, A4–6 to balance order without a watcher startup
for every save. Cargo timing spans the watcher rebuild notice through
Cargo's Finished line. Restart spans that line through the new listener
message. Total includes the final HTTP check. This checks liveness only.

The first run grouped saves by mode. It showed an apparent 687 ms
paired advantage for B, mostly in the identical Cargo command. To
check for timing drift a second pass started the watcher afresh for
each edit and alternated AB and BA. Startup before writing the file
is outside both timers. See [interleaved samples](interleaved.jsonl).

| Run and step | Local A | Prebind B | Median B − A | B faster |
|---|---:|---:|---:|---:|
| Grouped, debounce | 504.2 | 502.8 | −0.6 | 4/6 |
| Grouped, Cargo | 5009.0 | 4394.6 | −604.8 | 5/6 |
| Grouped, restart | 184.8 | 178.1 | −8.9 | 4/6 |
| Grouped, save to HTTP 200 | 5805.6 | 5080.6 | −686.8 | 5/6 |
| Interleaved, debounce | 502.9 | 505.3 | +1.7 | 1/6 |
| Interleaved, Cargo | 5011.9 | 5054.8 | +42.9 | 3/6 |
| Interleaved, restart | 187.5 | 189.8 | −3.0 | 3/6 |
| Interleaved, save to HTTP 200 | 5716.2 | 5756.0 | +39.8 | 3/6 |

The watcher explicitly excludes devtools and devtools-core, and the
provider lives outside watched directories. Setup rendering is never
called in the dev loop, so neither arm launches or reuses a provider on
save. Both rebuild the same server graph. A change to this setup helper
cannot speed up that loop. No production service or sensitive code
was migrated. The synthetic native calculation was limited to the
separate CLI experiment.

## Reproduction

From this branch with the same toolchain and a populated offline Cargo
cache, use a new scratch directory. Run one harness at a time. The
fixture uses Cargo metadata offline to add the exact native dependency
to the two disposable manifests before the locked warm runs.

```sh
scripts="$PWD/experiments/setup-provider/warm"
scratch=$(mktemp -d)
mkdir "$scratch/repo"
git archive af39b2e | tar -x -C "$scratch/repo"
touch "$scratch/repo/.warm-scratch"
(cd "$scratch/repo" && python3 "$scripts/measure.py") > "$scratch/cli.jsonl"
python3 "$scripts/summarize.py" "$scratch/cli.jsonl"
```

For the watcher, provision an empty disposable PostgreSQL database
bound only to 127.0.0.1 and set DATABASE_URL to its local URL with a
username and password. Use a free loopback port. The following runs
in a separate source copy and leaves database teardown to the caller.
The hash below applies only to the trusted local source build.

```sh
mkdir "$scratch/server"
git archive af39b2e | tar -x -C "$scratch/server"
(
  cd "$scratch/server"
  unset CARGO_TARGET_DIR
  cargo build --locked --offline --manifest-path experiments/setup-provider/Cargo.toml
  export REMAKE_SETUP_PROVIDER="$PWD/experiments/setup-provider/target/debug/setup-provider"
  export REMAKE_SETUP_SHA256="$(sha256sum "$REMAKE_SETUP_PROVIDER" | cut -d' ' -f1)"
  export REMAKE_DEV_ROOT="$PWD" WARM_DISPOSABLE=yes CARGO_NET_OFFLINE=true
  export BIND_ADDR=127.0.0.1:33871 APP_ORIGIN=http://127.0.0.1:33871
  export CLOUD_API_URL="$APP_ORIGIN" CARGO_TARGET_DIR="$scratch/target"
  python3 "$scripts/reload.py" > "$scratch/reload.jsonl"
  INTERLEAVE=1 python3 "$scripts/reload.py" > "$scratch/interleaved.jsonl"
)
python3 "$scripts/summarize.py" "$scratch/reload.jsonl"
python3 "$scripts/summarize.py" "$scratch/interleaved.jsonl"
```

The raw measurements are [setup](setup.jsonl), [native](native.jsonl),
[grouped reload](reload.jsonl) and [interleaved reload](interleaved.jsonl). Run `python3 summarize.py setup.jsonl native.jsonl reload.jsonl`
and separately `python3 summarize.py interleaved.jsonl` in this directory.
