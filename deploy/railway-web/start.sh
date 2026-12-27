#!/usr/bin/env bash
set -euo pipefail
umask 077
: "${REMAKE_WEB_SECRET:?}" "${REMAKE_WEB_RECOVERY_KEY:?}" "${RAILWAY_PUBLIC_DOMAIN:?}"
[[ "$RAILWAY_PUBLIC_DOMAIN" =~ ^[a-z0-9-]+\.up\.railway\.app$ ]]
[[ "${RAILWAY_VOLUME_MOUNT_PATH:-}" = /data && -d /data ]]
if (( EUID == 0 )); then
  install -d -o remake -g remake -m 0700 /data/web
  export HOME=/home/remake
  exec gosu remake bash "$0"
fi

source "$(dirname "${BASH_SOURCE[0]}")/config.sh"
store=/data/web/store
if [[ -n "${REMAKE_WEB_CHECK_PASSWORD:-}" ]]; then
  # A commissioning check is only possible before opening a persistent store.
  # No temporary login, session or preferences ever enter the production volume.
  [[ ! -e "$store" ]]
  store="$(mktemp -d)/store"
  config | minimal-cloud init "$store" hosted
  config | jq -c '{config:.,credentials:{email:"web-check@example.test",password:env.REMAKE_WEB_CHECK_PASSWORD}}' \
    | minimal-cloud user-add "$store" >/dev/null
  unset REMAKE_WEB_CHECK_PASSWORD
elif [[ ! -e "$store" ]]; then
  config | minimal-cloud init "$store" hosted
fi
config | minimal-cloud check "$store"
config | env -u REMAKE_WEB_SECRET -u REMAKE_WEB_RECOVERY_KEY minimal-cloud serve "$store" &
backend=$!
unset REMAKE_WEB_SECRET REMAKE_WEB_RECOVERY_KEY
caddy run --config /app/Caddyfile --adapter caddyfile &
gateway=$!
trap 'kill "$backend" "$gateway" 2>/dev/null || true' EXIT
trap 'exit 0' TERM INT
wait -n "$backend" "$gateway"
exit 1
