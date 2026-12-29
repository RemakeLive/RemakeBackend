#!/usr/bin/env bash
# Source once before provisioning. Commissioning clears its password before
# check and serve, so keep the registration decision fixed for this process.
allow_registration=false
allow_tiktok_live=false
if [ "${REMAKE_WEB_ALLOW_REGISTRATION:-}" = true ] && [ -z "${REMAKE_WEB_CHECK_PASSWORD:-}" ]; then
  allow_registration=true
fi
if [ "${REMAKE_WEB_TIKTOK_LIVE:-}" = true ] && [ -z "${REMAKE_WEB_CHECK_PASSWORD:-}" ]; then
  allow_tiktok_live=true
fi
readonly allow_registration allow_tiktok_live
unset REMAKE_WEB_ALLOW_REGISTRATION REMAKE_WEB_TIKTOK_LIVE REMAKE_WEB_DEV REMAKE_WEB_ORIGINS

# Only the configuration encoder gets these variables. Child services receive
# settings through the private stdin pipe, never through exported variables.
export -n REMAKE_WEB_GOOGLE_CLIENT_ID REMAKE_WEB_EMAIL REMAKE_WEB_MEMBERSHIP REMAKE_WEB_KICK_CLIENT_SECRET REMAKE_WEB_KICK_CLIENT_ID REMAKE_WEB_KICK_GUESTS
if [[ -n "${REMAKE_WEB_CHECK_PASSWORD:-}" ]]; then
  unset REMAKE_WEB_GOOGLE_CLIENT_ID REMAKE_WEB_EMAIL REMAKE_WEB_MEMBERSHIP REMAKE_WEB_KICK_CLIENT_SECRET REMAKE_WEB_KICK_CLIENT_ID REMAKE_WEB_KICK_GUESTS
fi

config() (
  export REMAKE_WEB_GOOGLE_CLIENT_ID REMAKE_WEB_EMAIL REMAKE_WEB_MEMBERSHIP REMAKE_WEB_KICK_CLIENT_SECRET REMAKE_WEB_KICK_CLIENT_ID REMAKE_WEB_KICK_GUESTS
  # fromjson diagnostics can include the original secret. Report a fixed
  # message on any error and require one complete, valid configuration.
  jq -enc --argjson registration "$allow_registration" --argjson live "$allow_tiktok_live" '
    def optional($name; $field; decode):
      if env | has($name) then {($field): (env[$name] | decode)} else {} end;
    def seconds: type == "number" and . == floor and . >= 0 and . <= 253402300799;
    def campaign:
      type == "object" and keys == ["end","start"] and
      (.start | seconds) and (.end | seconds) and
      .start < .end and .end <= 253402300799 - 30 * 86400;
    def membership:
      type == "object" and (keys - ["beta","supporters"] == []) and
      (has("beta") != true or (.beta | campaign)) and
      (has("supporters") != true or (.supporters |
        type == "object" and all(to_entries[];
          (.key | test("^u-[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}\\z")) and
          (.value | seconds and . > 0))));
    def email:
      type == "object" and keys == ["account_id","from","token"] and
      (.account_id | test("^[a-fA-F0-9]{32}\\z")) and
      (.from | test("^[^\\s@<>]+@[^\\s@<>]+\\.[^\\s@<>]+\\z")) and
      (.token | test("^[!-~]{20,4096}\\z")) and
      .token != env.REMAKE_WEB_SECRET and .token != env.REMAKE_WEB_RECOVERY_KEY;
    {
      mode:"hosted",port:3001,public_origin:("https://" + env.RAILWAY_PUBLIC_DOMAIN),
      web_origins:["https://remakelive.github.io","https://remakelive.stream"],allow_registration:$registration,
      allow_tiktok_live:$live,
      secret:env.REMAKE_WEB_SECRET,recovery_key:env.REMAKE_WEB_RECOVERY_KEY
    }
    + (if env | has("REMAKE_WEB_KICK_CLIENT_SECRET") then
        {kick: {
          client_id: (env.REMAKE_WEB_KICK_CLIENT_ID // "01MB164F7N967MM60BRPXM168G" | select(test("^[a-zA-Z0-9_-]{1,128}\\z"))),
          secret: (env.REMAKE_WEB_KICK_CLIENT_SECRET | select(test("^[!-~]{16,512}\\z")
              and . != env.REMAKE_WEB_SECRET and . != env.REMAKE_WEB_RECOVERY_KEY)),
          guests: (env.REMAKE_WEB_KICK_GUESTS // "[]" | fromjson | select(type == "array" and length <= 64))
        }}
      elif env | has("REMAKE_WEB_KICK_GUESTS") then empty else {} end)
    + optional("REMAKE_WEB_GOOGLE_CLIENT_ID"; "google_client_id";
        select(test("^[A-Za-z0-9-]{1,180}\\.apps\\.googleusercontent\\.com\\z")))
    + optional("REMAKE_WEB_EMAIL"; "email"; fromjson | select(email))
    + optional("REMAKE_WEB_MEMBERSHIP"; "membership"; fromjson | select(membership))
  ' 2>/dev/null || {
    echo "Invalid Railway web configuration. Check Kick, Google, email and membership settings." >&2
    exit 1
  }
)
