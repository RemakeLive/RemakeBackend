#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")"

# Test only the operator wrapper. The hosted binary has its own sqld suite.
fixture=$(mktemp -d)
trap 'rm -rf -- "$fixture"' EXIT
cat > "$fixture/minimal-cloud" <<'STUB'
#!/usr/bin/env bash
set -euo pipefail
printf '%s\n' "$*" >> "$LOG"
[[ $# == 2 && "$2" == --remote ]]
[[ ! -v REMAKE_WEB_SECRET && ! -v REMAKE_WEB_RECOVERY_KEY && ! -v private_config ]]
[[ ! -v REMAKE_WEB_DEV && ! -v REMAKE_WEB_ORIGINS ]]
jq -e '
  .mode == "hosted" and .port == 3001 and .public_origin == "https://fixture.up.railway.app"
  and .web_origins == ["https://remakelive.github.io", "https://remakelive.stream"]
  and .secret == ("a" * 64) and .recovery_key == ("b" * 64)
  and .remote.token == ("c" * 64) and .allow_registration and (.allow_tiktok_live | not)
' >/dev/null
echo 'private diagnostic' >&2
case "$1" in
  status)
    case "$RESULT" in
      offline) exit 1 ;;
      pending) echo '{"version":3,"target":6,"pending":true}' ;;
      unexpected) echo '{}' ;;
      *) echo '{"version":6,"target":6,"pending":false}' ;;
    esac ;;
  check) echo 'private diagnostic'; [[ "$RESULT" != failed ]] ;;
  *) exit 1 ;;
esac
STUB
chmod 700 "$fixture/minimal-cloud"

url=libsql://fixture-db.turso.io
token=$(printf 'c%.0s' {1..64})
valid=$(jq -nc --arg token "$token" --arg url "$url" '{token:$token,url:$url}')

exercise() {
  local expected=$1 outcome=$2 input=$3 output status=0
  shift 3
  : > "$fixture/log"
  output=$(printf '%s' "$input" | env -i PATH="$fixture:$PATH" LOG="$fixture/log" RESULT="$outcome" \
    RAILWAY_PUBLIC_DOMAIN=fixture.up.railway.app REMAKE_WEB_SECRET="$(printf 'a%.0s' {1..64})" \
    REMAKE_WEB_RECOVERY_KEY="$(printf 'b%.0s' {1..64})" REMAKE_WEB_ALLOW_REGISTRATION=true \
    REMAKE_WEB_ORIGINS='*' REMAKE_WEB_DEV=true "$@" bash check-turso.sh 2>&1) || status=$?
  [[ "$output" != *"private diagnostic"* && "$output" != *"$token"* && "$output" != *"$url"* ]]
  [[ "$(cat "$fixture/log")" == "$expected" ]]
  if [[ $outcome == ready ]]; then
    [[ $status == 0 && "$output" == 'Remote hosted checks passed.' ]]
  else
    [[ $status != 0 ]]
  fi
}

both=$'status --remote\ncheck --remote'
exercise "$both" ready "$valid"
exercise "$both" ready "${valid/libsql/https}"
exercise "$both" ready "${valid/turso.io/aws-us-east-2.turso.io}"
exercise '' invalid "${valid/turso.io/arbitrary.turso.io}"
exercise '' invalid "${valid/turso.io/aws-us-east-2.turso.io.example.com}"
exercise '' invalid "${valid/turso.io/aws-us-east-2.turso.io/path}"
exercise "$both" failed "$valid"
for result in offline pending unexpected; do
  exercise 'status --remote' "$result" "$valid"
done
for bad in '' '{}' "$valid$valid" "${valid/$token/}" "${valid/libsql/http}" "${valid/turso.io/example.test}"; do
  exercise '' invalid "$bad"
done
exercise '' invalid "$valid" REMAKE_WEB_CHECK_PASSWORD=commissioning
exercise '' invalid "$valid" RAILWAY_PUBLIC_DOMAIN=unexpected.test
exercise '' invalid "$valid" REMAKE_WEB_SECRET=
