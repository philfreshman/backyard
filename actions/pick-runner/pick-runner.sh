#!/usr/bin/env bash
# The shell glue of the pick-runner action: reads the inputs action.yml passes
# in the environment, asks GitHub for the repo's runners and writes the
# answer. The rule itself lives in rule.sh.
set -uo pipefail

# shellcheck source=SCRIPTDIR/rule.sh
source "$(dirname "${BASH_SOURCE[0]}")/rule.sh"

# The inputs, from the environment action.yml sets. A missing one counts as
# empty, so `set -u` never stops the script before it answers. The token
# leaves the environment, so no command this script starts inherits it.
token="${TOKEN:-}"
unset TOKEN
label="${LABEL:-}"
gate_label="${GATE_LABEL:-}"
fallback="${FALLBACK:-}"
event_name="${EVENT_NAME:-}"
repository="${REPOSITORY:-}"
head_repository="${HEAD_REPOSITORY:-}"
api_url="${API_URL:-}"

# Why the action answered as it did, for people reading the run.
# Usage: explain <reason>
explain() {
  case "$1" in
    mac) echo "the repo's gate is online" ;;
    untrusted-event) echo "only a push or a pull request from this repo may use the Mac" ;;
    no-token) echo "the token input is empty, for example because the RUNNER_STATUS_TOKEN secret is not set" ;;
    gate-offline) echo "no runner labelled \`$gate_label\` is online" ;;
    api-error) echo "the repo's runners could not be read; see the log" ;;
  esac
}

# Writes the action's outputs and the one-line step summary, and ends the
# script. It never fails: an answer is always written.
# Usage: answer <runner> <reason>
answer() {
  local line
  line="pick-runner: \`$1\`, reason \`$2\`: $(explain "$2")."

  echo "$line"
  echo "$line" >>"$GITHUB_STEP_SUMMARY"
  {
    echo "runner=$1"
    echo "reason=$2"
  } >>"$GITHUB_OUTPUT"
  exit 0
}

if ! is_trusted_event "$event_name" "$repository" "$head_repository"; then
  answer "$fallback" untrusted-event
fi

# A repo without the RUNNER_STATUS_TOKEN secret passes an empty string.
if [ -z "$token" ]; then
  answer "$fallback" no-token
fi

# One page of 100 runners: the gate plus at most one one-time runner per job
# the Mac runs. Every wait has a time limit, so a slow GitHub costs the
# workflow seconds, not minutes: no retry starts after 20 s, even when GitHub
# asks for a longer wait (Retry-After). The token goes to curl through stdin,
# so it never shows in the runner's process list.
if ! runners=$(
  printf 'Authorization: Bearer %s\n' "$token" |
    curl --silent --show-error --fail \
      --connect-timeout 5 --max-time 10 --retry 2 --retry-max-time 20 \
      --header @- \
      --header "Accept: application/vnd.github+json" \
      --header "X-GitHub-Api-Version: 2022-11-28" \
      "$api_url/repos/$repository/actions/runners?per_page=100"
); then
  answer "$fallback" api-error
fi

gate_status=0
gate_is_online "$gate_label" <<<"$runners" || gate_status=$?
case "$gate_status" in
  0) answer "$label" mac ;;
  1) answer "$fallback" gate-offline ;;
  *)
    echo "GitHub's answer holds no runner list." >&2
    answer "$fallback" api-error
    ;;
esac
