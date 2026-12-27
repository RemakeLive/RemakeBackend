#!/usr/bin/env bash
# Source once before provisioning. Commissioning clears its password before
# check and serve, so keep the registration decision fixed for this process.
allow_registration=false
if [ "${REMAKE_WEB_ALLOW_REGISTRATION:-}" = true ] && [ -z "${REMAKE_WEB_CHECK_PASSWORD:-}" ]; then
  allow_registration=true
fi
readonly allow_registration
unset REMAKE_WEB_ALLOW_REGISTRATION REMAKE_WEB_DEV REMAKE_WEB_ORIGINS

config() {
  jq -nc --argjson registration "$allow_registration" '{
    mode:"hosted",port:3001,public_origin:("https://" + env.RAILWAY_PUBLIC_DOMAIN),
    web_origins:["https://remakelive.github.io"],allow_registration:$registration,
    secret:env.REMAKE_WEB_SECRET,recovery_key:env.REMAKE_WEB_RECOVERY_KEY
  }'
}
