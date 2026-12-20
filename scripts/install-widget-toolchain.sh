#!/usr/bin/env bash
# Install the exact compiler shared with TikTools; no Cargo build required.
set -euo pipefail
test "$#" -eq 1
destination=$1
case "$(uname -s):$(uname -m)" in
  Linux:x86_64) asset=tiktools-toolchain-linux-x64 ;;
  *) echo "No reviewed widget-toolchain artifact for this host" >&2; exit 1 ;;
esac
tag=tools-v0.1.3
digest=0d6506908326036d9c5e0ffbc9959210808f4b33f97e55f8ccb53588076e2bb6
mkdir -p "$(dirname "$destination")"
temporary=$(mktemp "$(dirname "$destination")/.widget-toolchain.XXXXXXXX")
trap 'rm -f "$temporary"' EXIT
curl --fail --silent --show-error --location --proto '=https' --retry 2 --max-time 90 \
  "https://github.com/RemakeLive/tiktools-toolchain/releases/download/$tag/$asset" \
  --output "$temporary"
printf '%s  %s\n' "$digest" "$temporary" | sha256sum --check
chmod 0755 "$temporary"
mv -f "$temporary" "$destination"
