#!/usr/bin/env bash
# Spike for issue #9 (throwaway): does a gate die with the process that
# started it?
#
# Usage: spikes/gate-runner/parent-death.sh <name>
#   name  a gate added before with `gate.sh add` and not running
#
# A Node process stands in for the Backyard app (Electron's main process is
# Node). It starts the gate and is then killed with SIGKILL, as in a crash.
#   direct    Node spawns Runner.Listener itself (child_process.spawn,
#             default options).
#   watchdog  Node spawns watchdog.sh with a pipe as its stdin, and the
#             watchdog runs the listener.
# For each case the script prints when the listener ended, or that it is
# still running 10 s after the kill, and how long GitHub takes to show the
# gate offline. A listener that outlives its parent is stopped (SIGTERM).

set -euo pipefail

name="${1:?Usage: $0 <name>}"
here="$(cd "$(dirname "$0")" && pwd)"
gate="$here/gate.sh"
dir="${SPIKE_DIR:-$HOME/Library/Caches/backyard-spike}/gates/$name"

if ((BASH_VERSINFO[0] < 5)); then
  echo "Needs bash 5 or later for EPOCHREALTIME (macOS: brew install bash)." >&2
  exit 1
fi

# Starts `node` as a stand-in app that spawns the given command with a pipe
# as its stdin, writes the child's PID to listener.pid when the child is the
# listener itself, and then idles. Prints the Node process's PID.
start_parent() {
  node -e '
    const { spawn } = require("node:child_process");
    const { writeFileSync } = require("node:fs");
    const [pidFile, command, ...args] = process.argv.slice(1);
    const child = spawn(command, args, { stdio: ["pipe", "ignore", "ignore"] });
    if (command.endsWith("Runner.Listener")) writeFileSync(pidFile, String(child.pid));
    setInterval(() => {}, 1 << 30);
  ' "$dir/listener.pid" "$@" </dev/null >/dev/null 2>&1 &
  echo "$!"
}

since() {
  echo "$EPOCHREALTIME - $1" | bc | xargs printf '%.1f'
}

wait_status() {
  until [[ "$("$gate" status "$name")" == "$1" ]]; do sleep 2; done
}

try_case() {
  local label="$1" parent listener killed from="the app was killed"
  shift
  rm -f "$dir/listener.pid"
  parent="$(start_parent "$@")"
  wait_status online
  listener="$("$gate" pid "$name")"
  echo "$label: app (node) $parent, listener $listener, gate online; killing the app with SIGKILL"
  killed="$EPOCHREALTIME"
  kill -KILL "$parent"
  for ((tenth = 0; tenth < 100; tenth++)); do
    kill -0 "$listener" 2>/dev/null || break
    sleep 0.1
  done
  if kill -0 "$listener" 2>/dev/null; then
    echo "$label: listener still running 10 s later (parent now $(ps -o ppid= -p "$listener" | tr -d ' ')); stopping it"
    "$gate" stop "$name"
    killed="$EPOCHREALTIME" from="it was stopped"
  else
    echo "$label: listener ended $(since "$killed") s after the app was killed"
  fi
  wait_status offline
  echo "$label: GitHub shows the gate offline $(since "$killed") s after $from"
}

try_case direct "$dir/bin/Runner.Listener" run
try_case watchdog "$here/watchdog.sh" "$dir"
