#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")"

# Only exercise configuration generation with local placeholders. Each case
# gets the same startup sequence as a fresh container, without opening a store.
check_registration_config() (
  local expected=$1
  unset REMAKE_WEB_ALLOW_REGISTRATION REMAKE_WEB_TIKTOK_LIVE REMAKE_WEB_CHECK_PASSWORD
  export RAILWAY_PUBLIC_DOMAIN=fixture.up.railway.app
  export REMAKE_WEB_SECRET=fixture REMAKE_WEB_RECOVERY_KEY=another-fixture
  export REMAKE_WEB_DEV=true REMAKE_WEB_ORIGINS='*'
  if (( $# >= 2 )); then export REMAKE_WEB_ALLOW_REGISTRATION=$2; fi
  if (( $# >= 3 )); then export REMAKE_WEB_CHECK_PASSWORD=$3; fi
  if (( $# >= 4 )); then export REMAKE_WEB_TIKTOK_LIVE=$4; fi
  source ./config.sh
  [[ ! -v REMAKE_WEB_DEV && ! -v REMAKE_WEB_ORIGINS ]]
  config | jq -e --argjson expected "$expected" --argjson live "${5:-false}" '
    .allow_registration == $expected and
    .allow_tiktok_live == $live and
    .mode == "hosted" and .port == 3001 and
    .public_origin == "https://fixture.up.railway.app" and
    .web_origins == ["https://remakelive.github.io","https://remakelive.stream"]
  ' >/dev/null
  unset REMAKE_WEB_CHECK_PASSWORD
  config | jq -e --argjson expected "$expected" '.allow_registration == $expected' >/dev/null
)

check_registration_config false
for value in '' false TRUE 1 yes 'true ' ' true'; do
  check_registration_config false "$value"
done
check_registration_config true true
check_registration_config true true ''
check_registration_config false true commissioning
check_registration_config false false '' true true
check_registration_config true true '' TRUE false
check_registration_config false true commissioning true false
