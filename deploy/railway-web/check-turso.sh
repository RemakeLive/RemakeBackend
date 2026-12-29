#!/usr/bin/env bash
# Operator-only preflight. The deployment entry point never runs this file.
set +x +a
set -euo pipefail
umask 077

fail() {
  printf '%s\n' "$1" >&2
  exit 1
}

[[ $# == 0 && ! -t 0 ]] || fail 'Pipe one private JSON remote object on stdin.'
[[ ${RAILWAY_PUBLIC_DOMAIN:-} =~ ^[a-z0-9-]+\.up\.railway\.app$ ]] || fail 'Expected a Railway hostname.'
[[ -n ${REMAKE_WEB_SECRET:-} && -n ${REMAKE_WEB_RECOVERY_KEY:-} ]] || fail 'Missing hosted keys.'
[[ -z ${REMAKE_WEB_CHECK_PASSWORD:-} ]] || fail 'Commissioning and remote checks are separate.'

source "$(dirname "${BASH_SOURCE[0]}")/config.sh"
# The operator supplies only .remote. Keep the Railway application settings,
# including the allowed origins, under the same policy as the running service.
# The hosted CLI validates credentials, canonical URLs and the store binding.
unset private_config
private_config=$(
  { config && cat; } | jq -cse '
    select(length == 2)
    | .[1] as $db
    | select(($db | keys) == ["token", "url"])
    | select($db.url | test("\\A(https|libsql)://[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\\.aws-us-east-2)?\\.turso\\.io\\z"))
    | select($db.token | type == "string" and length > 0)
    | .[0] + { remote: $db }
  ' 2>/dev/null
) || fail 'Invalid Turso settings. Supply only url and token.'
unset REMAKE_WEB_SECRET REMAKE_WEB_RECOVERY_KEY

probe() {
  printf '%s\n' "$private_config" | minimal-cloud "$1" --remote 2>/dev/null
}

probe status | jq -se '
  length == 1 and (.[0] | .pending == false and (.version | type == "number") and .version == .target)
' >/dev/null 2>&1 || fail 'Remote status failed or migration is pending. Check the binding and schema.'
probe check >/dev/null || fail 'Remote schema, authentication or catalog check failed.'
printf '%s\n' 'Remote hosted checks passed.'
