#!/usr/bin/env bash
# Source after launching the backend. Only fixed component names and exit
# statuses enter the deployment logs; never commands, credentials or URLs.
supervise() {
  local backend=$1 gateway=$2 stopped= status=0
  cleanup() {
    trap '' TERM INT
    kill -TERM "$backend" "$gateway" 2>/dev/null || true
    # Bound shutdown even if a child ignores TERM. Poll the shell job table
    # rather than starting a persistent watchdog.
    local i
    for ((i=0; i<50; i++)); do
      [[ -n "$(jobs -pr)" ]] || break
      sleep 0.1
    done
    local child
    for child in $(jobs -pr); do
      if [[ "$child" == "$backend" || "$child" == "$gateway" ]]; then
        kill -KILL "$child" 2>/dev/null || true
      fi
    done
    wait "$backend" 2>/dev/null || true
    wait "$gateway" 2>/dev/null || true
  }
  trap cleanup EXIT
  trap 'echo "web supervisor: shutdown requested" >&2; exit 0' TERM INT
  wait -n -p stopped "$backend" "$gateway" || status=$?
  # wait -p unsets its destination when no child can be selected.
  if [[ "${stopped:-}" == "$backend" ]]; then
    echo "web supervisor: backend exited (status $status)" >&2
  elif [[ "${stopped:-}" == "$gateway" ]]; then
    echo "web supervisor: gateway exited (status $status)" >&2
  else
    echo "web supervisor: child wait failed (status $status)" >&2
  fi
  # Even a zero exit is unexpected for either long-running child.
  exit 1
}
