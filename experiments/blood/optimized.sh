#!/usr/bin/env bash
# Recompile the exact adapter with optimized Rust and a release Blood library.
# Run from the repository root after fetching the workspace and Blood packages.
set -euo pipefail
work=$(mktemp -d)
trap 'rm -rf -- "$work"' EXIT
mkdir "$work/src"
cp crates/cloud-api/src/blood_catalog.rs "$work/src/"
cp experiments/blood/optimized.rs "$work/src/lib.rs"
cp Cargo.lock "$work/"
cat > "$work/Cargo.toml" <<'TOML'
[package]
name = "catalog-timing"
version = "0.0.0"
edition = "2021"

[dependencies]
semver = "=1.0.28"
serde_json = "=1.0.157"

[workspace]
TOML
(
    cd crates/cloud-api/blood
    blood build catalog --release --emit staticlib -o "$work/libcatalog.a" >&2
)
export RUSTFLAGS="-L native=$work -l static=catalog"
cargo test --offline --release --manifest-path "$work/Cargo.toml" --lib -- --nocapture --test-threads=1
