#!/usr/bin/env bash
# Spike for issue #9 (throwaway): memory and CPU of idle gates.
#
# Usage: spikes/gate-runner/measure-idle.sh <count> [minutes] [interval]
#   count     gates spike-gate-1 … spike-gate-<count>, added before with
#             `gate.sh add` and not running
#   minutes   how long to sample, default 5
#   interval  seconds between samples, default 10
#
# Starts the gates, waits until GitHub shows them all online and one more
# minute to settle, then samples every listener (an idle gate is one process,
# Runner.Listener, with no children):
#   footprint  memory macOS counts against the process (`footprint`, what
#              Activity Monitor shows as Memory); excludes shared code pages
#   rss        resident memory (`ps`), includes the code pages shared through
#              the hard-linked install
#   cpu        CPU time used during the window, as % of one core
# Prints the sum over all gates per sample and the averages at the end, then
# stops the gates cleanly.

set -euo pipefail

count="${1:?Usage: $0 <count> [minutes] [interval]}"
minutes="${2:-5}"
interval="${3:-10}"
gate="$(dirname "$0")/gate.sh"
names=()
for ((i = 1; i <= count; i++)); do names+=("spike-gate-$i"); done

if ((BASH_VERSINFO[0] < 5)); then
  echo "Needs bash 5 or later for EPOCHREALTIME (macOS: brew install bash)." >&2
  exit 1
fi

stop_all() {
  local name
  for name in "${names[@]}"; do "$gate" stop "$name"; done
}
trap stop_all EXIT

# Seconds of CPU time used so far by the given processes together.
cpu_seconds() {
  ps -o time= -p "$(IFS=,; echo "$*")" | awk '
    { n = split($1, part, ":"); s = 0; for (i = 1; i <= n; i++) s = s * 60 + part[i]; total += s }
    END { printf "%.2f", total }'
}

# Footprint of one process in KB.
footprint_kb() {
  footprint -p "$1" 2>/dev/null | awk '
    /Footprint:/ {
      for (i = 1; i <= NF; i++) if ($i == "Footprint:") { v = $(i + 1); u = $(i + 2) }
      if (u == "GB") v *= 1048576; else if (u == "MB") v *= 1024; else if (u == "B") v /= 1024
      printf "%d", v; exit
    }'
}

wait_online() {
  local name
  for name in "${names[@]}"; do
    until [[ "$("$gate" status "$name")" == online ]]; do sleep 2; done
  done
}

pids=()
for name in "${names[@]}"; do pids+=("$("$gate" start "$name")"); done
wait_online
echo "All $count gates online; settling for 60 s."
sleep 60

samples="$((minutes * 60 / interval))"
foot_sum=0 rss_sum=0 foot_max=0
cpu_start="$(cpu_seconds "${pids[@]}")"
start="$EPOCHREALTIME"
echo "sample  footprint MB  rss MB  (sum over $count gates)"
for ((s = 1; s <= samples; s++)); do
  sleep "$interval"
  foot=0
  for pid in "${pids[@]}"; do foot=$((foot + $(footprint_kb "$pid"))); done
  rss="$(ps -o rss= -p "$(IFS=,; echo "${pids[*]}")" | awk '{ t += $1 } END { print t }')"
  foot_sum=$((foot_sum + foot)) rss_sum=$((rss_sum + rss))
  if ((foot > foot_max)); then foot_max="$foot"; fi
  printf '%6d  %12d  %6d\n' "$s" $((foot / 1024)) $((rss / 1024))
done
cpu_end="$(cpu_seconds "${pids[@]}")"
elapsed="$(echo "$EPOCHREALTIME - $start" | bc)"

echo "Over $minutes min, $count gates:"
echo "  footprint: average $((foot_sum / samples / 1024)) MB in all, $((foot_sum / samples / count / 1024)) MB per gate; highest sum $((foot_max / 1024)) MB"
echo "  rss:       average $((rss_sum / samples / 1024)) MB in all, $((rss_sum / samples / count / 1024)) MB per gate"
echo "  cpu:       $(echo "scale=3; ($cpu_end - $cpu_start) * 100 / $elapsed" | bc) % of one core in all ($(echo "$cpu_end - $cpu_start" | bc) s of CPU in ${elapsed%.*} s)"
