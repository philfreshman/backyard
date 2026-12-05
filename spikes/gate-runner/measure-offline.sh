#!/usr/bin/env bash
# Spike for issue #9 (throwaway): how long GitHub keeps showing a gate online
# after its process ends.
#
# Usage: spikes/gate-runner/measure-offline.sh <name> [runs] [signal]
#   name    a gate added before with `gate.sh add` and not running
#   runs    default 3
#   signal  default KILL (the process dies without telling GitHub);
#           TERM for a clean stop
#
# Each run starts the gate and times until GitHub shows it online, waits 30 s,
# sends the signal and times until GitHub shows it offline. Status is read from
# the REST API (`gate.sh status`) every 2 s, so each time is up to ~3 s late.
# A start right after a KILL also shows how long the runner needs to replace
# the session the killed process left behind.

set -euo pipefail

name="${1:?Usage: $0 <name> [runs] [signal]}"
runs="${2:-3}"
signal="${3:-KILL}"
gate="$(dirname "$0")/gate.sh"
limit=900

if ((BASH_VERSINFO[0] < 5)); then
  echo "Needs bash 5 or later for EPOCHREALTIME (macOS: brew install bash)." >&2
  exit 1
fi

# Waits until the gate's status is $1 and prints the seconds since $2.
seconds_until() {
  local want="$1" since="$2" now
  while :; do
    now="$EPOCHREALTIME"
    if [[ "$("$gate" status "$name")" == "$want" ]]; then
      echo "$now - $since" | bc | xargs printf '%.0f\n'
      return
    fi
    if (($(echo "$now - $since > $limit" | bc))); then
      echo "Gate $name not $want after $limit s." >&2
      exit 1
    fi
    sleep 2
  done
}

median() {
  sort -n | awk '{ v[NR] = $1 } END { print v[int((NR + 1) / 2)] }'
}

onlines=() offlines=()
for ((run = 1; run <= runs; run++)); do
  start="$EPOCHREALTIME"
  pid="$("$gate" start "$name")"
  online="$(seconds_until online "$start")"
  sleep 30
  stopped="$EPOCHREALTIME"
  "$gate" stop "$name" "$signal"
  offline="$(seconds_until offline "$stopped")"
  echo "run $run (pid $pid): online after $online s; after SIG$signal offline after $offline s"
  onlines+=("$online") offlines+=("$offline")
done

echo "Medians of $runs runs: online after $(printf '%s\n' "${onlines[@]}" | median) s, offline after SIG$signal $(printf '%s\n' "${offlines[@]}" | median) s"
