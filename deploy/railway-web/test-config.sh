#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")"
unset REMAKE_WEB_GOOGLE_CLIENT_ID REMAKE_WEB_EMAIL REMAKE_WEB_MEMBERSHIP
unset REMAKE_WEB_CHECK_PASSWORD REMAKE_WEB_ALLOW_REGISTRATION REMAKE_WEB_TIKTOK_LIVE
export RAILWAY_PUBLIC_DOMAIN=fixture.up.railway.app
export REMAKE_WEB_SECRET=fixture REMAKE_WEB_RECOVERY_KEY=another-fixture

# Only exercise configuration generation with local placeholders. Each case
# gets the same startup sequence as a fresh container, without opening a store.
check_registration_config() (
  local expected=$1
  export REMAKE_WEB_DEV=true REMAKE_WEB_ORIGINS='*'
  if (( $# >= 2 )); then export REMAKE_WEB_ALLOW_REGISTRATION=$2; fi
  if (( $# >= 3 )); then export REMAKE_WEB_CHECK_PASSWORD=$3; fi
  if (( $# >= 4 )); then export REMAKE_WEB_TIKTOK_LIVE=$4; fi
  source ./config.sh
  [[ ! -v REMAKE_WEB_DEV && ! -v REMAKE_WEB_ORIGINS ]]
  config | jq -e --argjson expected "$expected" --argjson live "${5:-false}" '
    .allow_registration == $expected and
    .allow_tiktok_live == $live and
    (has("kick") or has("email") or has("google_client_id") or has("membership") | not) and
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

check_account_config() (
  export REMAKE_WEB_KICK_CLIENT_SECRET=synthetic-secret-only
  export REMAKE_WEB_KICK_GUESTS='[]'
  export REMAKE_WEB_GOOGLE_CLIENT_ID=fixture.apps.googleusercontent.com
  export REMAKE_WEB_EMAIL='{"account_id":"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa","from":"hello@example.invalid","token":"private-fixture-token"}'
  export REMAKE_WEB_MEMBERSHIP='{"beta":{"start":0,"end":10},"supporters":{"u-00000000-0000-0000-0000-000000000001":20}}'
  if [[ "$1" = commissioning ]]; then export REMAKE_WEB_CHECK_PASSWORD=fixture; fi
  source ./config.sh
  unset REMAKE_WEB_CHECK_PASSWORD
  if [[ "$1" = commissioning ]]; then
    config | jq -e 'has("kick") or has("email") or has("google_client_id") or has("membership") | not' >/dev/null
  else
    config | jq -e '
      .kick.guests == [] and .kick.secret == "synthetic-secret-only" and
      .google_client_id == "fixture.apps.googleusercontent.com" and
      .email.from == "hello@example.invalid" and .email.token == "private-fixture-token" and
      .membership.beta == {"start":0,"end":10} and
      .membership.supporters["u-00000000-0000-0000-0000-000000000001"] == 20
    ' >/dev/null
  fi
  # Verify child processes receive none of the configuration inputs.
  bash -c '[[ ! -v REMAKE_WEB_GOOGLE_CLIENT_ID && ! -v REMAKE_WEB_KICK_CLIENT_SECRET && ! -v REMAKE_WEB_KICK_GUESTS && ! -v REMAKE_WEB_EMAIL && ! -v REMAKE_WEB_MEMBERSHIP ]]'
)

check_account_config enabled
check_account_config commissioning

reject_account_config() (
  export "$1=$2"
  source ./config.sh
  local result
  if result=$(config 2>&1); then
    echo "Expected rejection for $1" >&2
    exit 1
  fi
  # No partial output or jq diagnostics containing any setting value.
  [[ "$result" = "Invalid Railway web configuration. Check Kick, Google, email and membership settings." ]]
)

reject_account_config REMAKE_WEB_GOOGLE_CLIENT_ID 'fixture.apps.googleusercontent.com.invalid'
reject_account_config REMAKE_WEB_GOOGLE_CLIENT_ID ''
reject_account_config REMAKE_WEB_EMAIL '{"token":"private-fixture-token",'
reject_account_config REMAKE_WEB_EMAIL '{"token":"private-fixture-token"}'
reject_account_config REMAKE_WEB_EMAIL '{"account_id":"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa","from":"a@example.test","token":"private-fixture-token","other":1}'
reject_account_config REMAKE_WEB_MEMBERSHIP '{"beta":{"start":0,"end":1,"days":1}}'
reject_account_config REMAKE_WEB_MEMBERSHIP '{"beta":{"start":2,"end":2}}'
reject_account_config REMAKE_WEB_MEMBERSHIP '{"supporters":{"owner@example.invalid":10}}'
reject_account_config REMAKE_WEB_MEMBERSHIP '{"supporters":{"u-00000000-0000-0000-0000-000000000001":0}}'
reject_account_config REMAKE_WEB_MEMBERSHIP '{"supporters":[]}'
reject_account_config REMAKE_WEB_MEMBERSHIP '{"beta":null}'
reject_account_config REMAKE_WEB_MEMBERSHIP '{"plan":"max"}'
reject_account_config REMAKE_WEB_MEMBERSHIP 'null'
reject_account_config REMAKE_WEB_MEMBERSHIP 'not-json'

reject_account_config REMAKE_WEB_KICK_CLIENT_SECRET 'short'
reject_account_config REMAKE_WEB_KICK_GUESTS '[]'
