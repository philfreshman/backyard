#!/usr/bin/env bash
# The rule pick-runner decides by, as pure functions: they read only their
# arguments and stdin, and answer with their exit status (0 = yes).
# pick-runner.sh sources this file; the tests in test/ call it directly.

# Whether the event that started the workflow may run on the Mac.
# Usage: is_trusted_event <event name> <repository> <head repository>
is_trusted_event() {
  local event="$1" repository="$2" head_repository="$3"

  case "$event" in
    push) return 0 ;;
    pull_request) [ -n "$head_repository" ] && [ "$head_repository" = "$repository" ] ;;
    *) return 1 ;;
  esac
}

# Whether the repo's gate is online, from the answer of
# GET /repos/{owner}/{repo}/actions/runners on stdin. Answers 0 when it is
# online, 1 when it is offline or missing, and 2 when stdin is not such an
# answer (for example an error message or an HTML page).
# Usage: gate_is_online <gate label> < runners.json
gate_is_online() {
  local status=0

  jq --exit-status --arg gate "$1" '
    if (.runners | type) != "array" then error("not a runner list") end
    | any(.runners[]; .status == "online" and any(.labels[]; .name == $gate))
  ' >/dev/null 2>&1 || status=$?

  case "$status" in
    0 | 1) return "$status" ;;
    *) return 2 ;;
  esac
}
