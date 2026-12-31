#!/usr/bin/env bash
set -euo pipefail
source_dir=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT

run_case() {
  local name=$1 expected=$2 message=$3 pid status=0
  CASE=$name bash -c '
    set -euo pipefail
    source "$1/supervise.sh"
    case "$CASE" in
      backend) (sleep 0.2; exit 7) & backend=$!; sleep 60 & gateway=$! ;;
      gateway) sleep 60 & backend=$!; (sleep 0.2; exit 0) & gateway=$! ;;
      shutdown) sleep 60 & backend=$!; sleep 60 & gateway=$! ;;
    esac
    printf "%s %s\n" "$backend" "$gateway" > "$2"
    supervise "$backend" "$gateway"
  ' _ "$source_dir" "$tmp/pids" > "$tmp/log" 2>&1 &
  pid=$!
  for _ in {1..100}; do [[ -s "$tmp/pids" ]] && break; sleep 0.01; done
  [[ -s "$tmp/pids" ]]
  if [[ "$name" == shutdown ]]; then
    # Allow the supervisor to enter wait before delivering the signal.
    sleep 0.1
    kill -TERM "$pid"
  fi
  wait "$pid" || status=$?
  [[ "$status" == "$expected" ]]
  grep -Fx "web supervisor: $message" "$tmp/log"
  read -r backend gateway < "$tmp/pids"
  ! kill -0 "$backend" 2>/dev/null
  ! kill -0 "$gateway" 2>/dev/null
  rm "$tmp/pids"
}

run_case backend 1 'backend exited (status 7)'
run_case gateway 1 'gateway exited (status 0)'
run_case shutdown 0 'shutdown requested'

# Both services can exit before the supervisor enters wait. Exercise the
# failed wait path with already reaped children so the result is deterministic.
status=0
bash -c '
  set -euo pipefail
  source "$1/supervise.sh"
  (exit 7) & backend=$!
  (exit 1) & gateway=$!
  wait "$backend" || :
  wait "$gateway" || :
  supervise "$backend" "$gateway"
' _ "$source_dir" > "$tmp/log" 2>&1 || status=$?
[[ "$status" == 1 ]]
grep -Fx 'web supervisor: child wait failed (status 127)' "$tmp/log"
! grep -F 'unbound variable' "$tmp/log"
