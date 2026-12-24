# Reproduce the server measurements

Use a disposable checkout of this branch. The reload, edit-test and rebuild
scripts temporarily change source. Start in the repository root with a
trusted Rust toolchain and ordinary repository access. Fetch locked sources
before going offline. For SDK provenance and the two TikTools references see
[the control](../setup-provider/README.md). The original backend had no SDK
release to substitute. The provider source is pinned to the verified rc.3
commit. The lightweight client uses the pinned environment-exclusion revision.
Recheck the release index and 38 files with
`python3 experiments/setup-provider/verify-sdk.py /path/to/plugins-example-tiktools /path/to/prebind`.

## Build trusted local artifacts

The digests below identify output from **your reviewed local build**. For a
distributed binary provision its expected digest independently. Never compute
a trust pin from an untrusted download. Do not use a writable shared directory.

```sh
unset CARGO_TARGET_DIR
d=experiments/backend
scratch=$(mktemp -d)
export BACKEND_LINK_LOG="$scratch/links"
export CARGO_TARGET_X86_64_UNKNOWN_LINUX_GNU_LINKER="$PWD/$d/linker.py"
cargo fetch --locked
for p in migration-provider catalog-provider backend; do
  cargo fetch --locked --manifest-path "experiments/$p/Cargo.toml"
done
export CARGO_NET_OFFLINE=true
for p in migration-provider catalog-provider; do
  time cargo build --locked --timings --manifest-path "experiments/$p/Cargo.toml"
done
export REMAKE_MIGRATION_PROVIDER="$PWD/experiments/migration-provider/target/debug/migration-provider"
export REMAKE_CATALOG_PROVIDER="$PWD/experiments/catalog-provider/target/debug/catalog-provider"
export REMAKE_MIGRATION_SHA256="$(sha256sum "$REMAKE_MIGRATION_PROVIDER" | cut -d' ' -f1)"
export REMAKE_CATALOG_SHA256="$(sha256sum "$REMAKE_CATALOG_PROVIDER" | cut -d' ' -f1)"
```

For local CLI use set `REMAKE_PREBIND_MIGRATIONS=1` for both operations.
Unset it for default behavior. This setting affects development, build,
check and tests for cloud-api. Release commands do not add these flags.
The combined workspace selection keeps devtools/local-setup. Direct Cargo
allows independent selection with `--features prebind-catalog` or
`--no-default-features --features prebind-migrations`. Cargo unifies
features. With both migration modes enabled the inline macro wins. A bare
cloud-api `--no-default-features` must now explicitly select a migrator.

## Measure

```sh
export BACKEND_A="$scratch/local" BACKEND_B="$scratch/consumer"
# For the original baseline use a separate checkout of 0abd3f0 for this line.
time CARGO_TARGET_DIR="$BACKEND_A" cargo build --locked --timings -p cloud-api
time CARGO_TARGET_DIR="$BACKEND_B" cargo build --locked --timings -p cloud-api \
  --no-default-features --features prebind-migrations
python3 "$d/graph.py" > "$scratch/graph.csv"
python3 "$d/inventory.py" inline="$BACKEND_A/cargo-timings/cargo-timing.html" \
  migrations="$BACKEND_B/cargo-timings/cargo-timing.html" \
  generator=experiments/migration-provider/target/cargo-timings/cargo-timing.html \
  catalog=experiments/catalog-provider/target/cargo-timings/cargo-timing.html > "$scratch/units.csv"
python3 "$d/warm.py" > "$scratch/warm.jsonl"
cargo run --locked --manifest-path "$d/Cargo.toml" > "$scratch/ipc.csv"
WARM_DISPOSABLE=yes python3 "$d/rebuild.py" > "$scratch/rebuild.jsonl"
# Check that restored binaries still match before continuing.
printf '%s  %s\n' "$REMAKE_MIGRATION_SHA256" "$REMAKE_MIGRATION_PROVIDER" \
  "$REMAKE_CATALOG_SHA256" "$REMAKE_CATALOG_PROVIDER" | sha256sum -c -
```

For the watcher provide DATABASE_URL pointing to a **disposable**, empty
PostgreSQL database on 127.0.0.1 with login credentials. Set CLOUD_TEST_DATABASE_URL
to a second disposable database named cloud_test on the same loopback server.
Install the repository-pinned widget toolchain and set REMAKE_TOOLCHAIN_BIN
as in CI. Keep the database server tools on PATH. Use a free loopback port.

```sh
export REMAKE_DEV_ROOT="$PWD" WARM_DISPOSABLE=yes CLOUD_TEST_FAST_HASH=1
export APP_ORIGIN=http://127.0.0.1:33871 BIND_ADDR=127.0.0.1:33871
export CLOUD_API_URL="$APP_ORIGIN"
BACKEND_PAIR=1 INTERLEAVE=1 CARGO_TARGET_DIR="$scratch/outer" \
  python3 experiments/setup-provider/warm/reload.py > "$scratch/reload.jsonl"
export CARGO_TARGET_DIR="$scratch/suite"
for mode in local combined; do
  set --
  if [ "$mode" = combined ]; then
    set -- --no-default-features --features cloud-api/prebind-migrations,cloud-api/prebind-catalog,devtools/local-setup
  fi
  cargo test --locked --workspace --timings --no-fail-fast "$@"
  cargo test --locked --workspace --no-fail-fast "$@" -- --ignored \
    --skip google_jwks_live_refresh_smoke --skip staging_official_packages_install_with_pinned_client \
    --skip real_clamav_scans_staging_packages --skip actual_app_sdk_epoch_contract_against_postgres \
    --skip real_backend_epoch_contract
done
python3 "$d/edit_test.py" > "$scratch/edit-test.jsonl"
python3 "$d/summary.py" "$scratch"
```

Omit the scratch argument to summarize the committed files. The workspace inventory uses
`workspace-tests=.../cargo-timings/cargo-timing.html` from the first clean
workspace test on the baseline. The epoch test is separately run with each
mode's own real_backend_epoch binary and server test harness as in CI.
Stop your disposable database and remove only your own scratch output after use.
