#!/usr/bin/env bash
set -euo pipefail
umask 077
cd /app
: "${REMAKE_TEST_SECRET:?}" "${REMAKE_TEST_RECOVERY_KEY:?}" "${REMAKE_TEST_EMAIL:?}" "${REMAKE_TEST_PASSWORD:?}" "${REMAKE_TEST_ORIGIN:?}"
export REMAKE_TEST_ORIGIN
mkdir -p .data
config() { python3 -c 'import json,os; print(json.dumps(dict(mode="hosted",port=3001,public_origin=os.environ["REMAKE_TEST_ORIGIN"],secret=os.environ["REMAKE_TEST_SECRET"],recovery_key=os.environ["REMAKE_TEST_RECOVERY_KEY"])))'; }
if [[ ! -d .data/store ]]; then
  config | minimal-cloud init .data/store hosted
  config | python3 -c 'import json,os,sys; print(json.dumps(dict(config=json.load(sys.stdin),credentials=dict(email=os.environ["REMAKE_TEST_EMAIL"],password=os.environ["REMAKE_TEST_PASSWORD"]))))' | minimal-cloud user-add .data/store >/dev/null
fi
config | minimal-cloud check .data/store
config | minimal-cloud serve .data/store &
backend=$!
caddy run --config /app/Caddyfile --adapter caddyfile &
gateway=$!
trap 'kill "$backend" "$gateway" 2>/dev/null || true' EXIT
trap 'exit 0' TERM INT
wait -n "$backend" "$gateway"
# If either exits, restart the whole container rather than run half the service.
exit 1
