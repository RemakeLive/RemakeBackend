#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")"
out=$(mktemp -d)
trap 'rm -rf "$out"' EXIT
clever --version
for file in balance negative pagination; do
    clever check "$file.clvr"
    status=0
    clever prove "$file.clvr" -o "$out/$file.json" >"$out/$file.log" 2>&1 || status=$?
    cat "$out/$file.log"
    echo "exit $status"
    if [[ $file == negative ]]; then
        [[ $status == 4 ]]
        grep -q 'conservation  false:' "$out/$file.log"
    else
        [[ $status == 0 ]]
    fi
done
clever js pagination.clvr -o "$out/page.mjs"
clever wasm pagination.clvr --direct -o "$out/page.wasm"
node verify.mjs "$out/page.mjs" "$out/page.wasm"
