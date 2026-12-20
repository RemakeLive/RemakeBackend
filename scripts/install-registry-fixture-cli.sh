#!/usr/bin/env bash
# Install the pinned plugin CLI for disposable fixtures; no Cargo build required.
set -euo pipefail
test "$#" -eq 1
destination=$1
case "$(uname -s):$(uname -m)" in
  Linux:x86_64) asset=tiktools-plugin-linux-x64 ;;
  *) echo "No reviewed plugin-cli artifact for this host" >&2; exit 1 ;;
esac
tag=tools-v0.1.3
digest=0e79fd2fd6c58a497d15f9b89263eb97ffcb7ffcf375aaf78fc4dbd3a30eacf2
mkdir -p "$(dirname "$destination")"
temporary=$(mktemp "$(dirname "$destination")/.plugin-cli.XXXXXXXX")
trap 'rm -f "$temporary"' EXIT
curl --fail --silent --show-error --location --proto '=https' --retry 2 --max-time 90 \
  "https://github.com/RemakeLive/tiktools-toolchain/releases/download/$tag/$asset" \
  --output "$temporary"
printf '%s  %s\n' "$digest" "$temporary" | sha256sum --check
chmod 0755 "$temporary"
mv -f "$temporary" "$destination"
