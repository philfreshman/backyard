#!/usr/bin/env bash
# Spike for issue #9 (throwaway): runs one gate and stops it cleanly as soon
# as the process that started this script is gone.
#
# Usage: spikes/gate-runner/watchdog.sh <gate folder>
#
# The parent starts this script with a pipe as its stdin and never writes to
# it. When the parent ends, also through `kill -9` or a crash, the kernel
# closes the pipe and the read here returns. The watchdog then sends the
# listener SIGTERM (not SIGINT: a program started in the background by a
# script inherits SIGINT ignored), so the listener ends its session and GitHub
# shows the gate offline at once. If the listener ends first, the watchdog
# ends too. A SIGTERM, SIGINT or SIGHUP sent to the watchdog itself is passed
# on to the listener as SIGTERM, so the app can also stop a gate on purpose by
# signalling its watchdog (Node's `child.kill()` sends SIGTERM).
#
# Needs bash 5.1 or later for `wait -n` with process IDs. The app's real
# watchdog will not be a bash script but a small Node script or compiled
# helper, so it does not depend on Homebrew's bash.

set -euo pipefail

if ((BASH_VERSINFO[0] < 5 || (BASH_VERSINFO[0] == 5 && BASH_VERSINFO[1] < 1))); then
  echo "Needs bash 5.1 or later for wait -n with process IDs (macOS: brew install bash)." >&2
  exit 1
fi

dir="${1:?Usage: $0 <gate folder>}"

exec 3<&0
"$dir/bin/Runner.Listener" run </dev/null >>"$dir/listener.log" 2>&1 &
listener="$!"
echo "$listener" >"$dir/listener.pid"
cat <&3 >/dev/null &
reader="$!"
trap 'kill -TERM "$listener" 2>/dev/null || true' TERM INT HUP

wait -n "$listener" "$reader" || true
if kill -0 "$listener" 2>/dev/null; then
  kill -TERM "$listener"
  wait "$listener" || true
fi
kill "$reader" 2>/dev/null || true
