#!/usr/bin/env bash
# Spike for issue #13 (throwaway): checks that a fine-grained token with only
# the permissions in docs/overview.md ("GitHub access") can make every GitHub
# API call the Backyard app makes, and nothing more.
#
# Usage: GH_TOKEN=<fine-grained token> spikes/token-permissions/check.sh <owner/repo> <workflow file>
#   owner/repo     a private test repo, never a public one (backyard-test)
#   workflow file  a workflow_dispatch workflow whose job never starts because
#                  no runner has its label (backyard-test: gate-control.yml)
#
# It runs each call, prints its HTTP status and the permissions GitHub says the
# call needs (the x-accepted-github-permissions header, sent for fine-grained
# tokens), and never prints a response body: some hold tokens. What it creates
# (a one-time runner, a placeholder secret, a run) it removes again, also when
# it stops part-way: the exit trap deletes the runner and the secret and
# cancels the run. The last two calls need a permission the token must not
# have; they pass only when GitHub answers 403 or 404.

set -euo pipefail

repo="${1:?Usage: GH_TOKEN=<token> $0 <owner/repo> <workflow file>}"
workflow="${2:?Usage: GH_TOKEN=<token> $0 <owner/repo> <workflow file>}"
secret=BACKYARD_PERMISSION_CHECK
r="repos/$repo"

if [[ -z "${GH_TOKEN:-}" ]]; then
  echo "Set GH_TOKEN to the fine-grained token to check (only in this shell)." >&2
  exit 1
fi

failed=()
finished=false
created_runner=""
created_secret=false
dispatched=false
started_run=""
last_status=""
body="$(mktemp)"

fail() {
  failed+=("$1")
}

# Removes what the script created and is not yet removed, then prints the summary.
cleanup() {
  if [[ -n "$created_runner" ]]; then
    gh api --method DELETE "$r/actions/runners/$created_runner" >/dev/null 2>&1 || true
  fi
  if [[ "$created_secret" == true ]]; then
    gh api --method DELETE "$r/actions/secrets/$secret" >/dev/null 2>&1 || true
  fi
  if [[ -n "$started_run" ]]; then
    gh api --method POST "$r/actions/runs/$started_run/cancel" >/dev/null 2>&1 || true
  elif [[ "$dispatched" == true ]]; then
    fail "a run of $workflow was started but not found; cancel it in the repo's Actions tab"
  fi
  rm -f "$body"

  echo
  if [[ "$finished" != true ]]; then
    fail "stopped before the end (a command failed); cleaned up what it had created"
  fi
  if ((${#failed[@]} > 0)); then
    echo "${#failed[@]} check(s) failed:"
    printf '  - %s\n' "${failed[@]}"
    exit 1
  fi
  echo "All checks passed."
}
trap cleanup EXIT

# Prints one result line: ok or FAIL, status, method, path and the permissions
# GitHub names. $expect is allowed (needs a 2xx, or $3 for a redirect) or
# refused (needs 403 or 404).
report() {
  local expect="$1" status="$2" method="$3" path="$4" accepted="$5" allowed_status="${6:-2[0-9][0-9]}"
  local verdict=ok
  last_status="$status"
  if [[ "$expect" == allowed && ! "$status" =~ ^${allowed_status}$ ]] ||
    [[ "$expect" == refused && ! "$status" =~ ^(403|404)$ ]]; then
    verdict=FAIL
    fail "$method $path answered ${status:-nothing} ($expect expected)"
  fi
  printf '%-4s %-3s %-6s %-70s needs: %s\n' "$verdict" "${status:-?}" "$method" "$path" "${accepted:-?}"
}

# Runs one call through gh. The response body goes to $body (for the calls
# that need an id from it), never to the screen.
call() {
  local expect="$1" method="$2" path="$3"
  shift 3
  local response status accepted
  response="$(gh api --include --method "$method" "$path" "$@" 2>/dev/null || true)"
  status="$(printf '%s\n' "$response" | sed -n '1s/^HTTP\/[0-9.]* \([0-9]*\).*/\1/p')"
  accepted="$(printf '%s\n' "$response" | tr -d '\r' | sed -n 's/^[Xx]-[Aa]ccepted-[Gg]it[Hh]ub-[Pp]ermissions: //p')"
  printf '%s\n' "$response" | tr -d '\r' | sed '1,/^$/d' >"$body"
  report "$expect" "$status" "$method" "$path" "$accepted"
}

# A job's log answers with a redirect to the file, which gh would follow (and
# the file may be gone). curl without -L checks the API's own answer; the token
# goes to curl on stdin, not on the command line.
call_redirect() {
  local path="$1" headers status accepted
  headers="$(printf 'Authorization: Bearer %s\n' "$GH_TOKEN" |
    curl --silent --output /dev/null --dump-header - --header @- \
      --header 'Accept: application/vnd.github+json' "https://api.github.com/$path" |
    tr -d '\r' || true)"
  status="$(printf '%s\n' "$headers" | sed -n '1s/^HTTP\/[0-9.]* \([0-9]*\).*/\1/p')"
  accepted="$(printf '%s\n' "$headers" | sed -n 's/^[Xx]-[Aa]ccepted-[Gg]it[Hh]ub-[Pp]ermissions: //p')"
  report allowed "$status" GET "$path" "$accepted" 302
}

json() {
  jq -r "$1" "$body" 2>/dev/null || true
}

# Waits up to 30 s for the started run to be completed.
wait_completed() {
  for _ in $(seq 1 15); do
    sleep 2
    [[ "$(gh api "$r/actions/runs/$started_run" --jq .status 2>/dev/null || true)" == completed ]] && return 0
  done
  return 1
}

echo "# Metadata: read"
call allowed GET "$r"
default_branch="$(json .default_branch)"

echo "# Actions: read (polling, trust check, job details, log after the job)"
call allowed GET "$r/actions/runs?status=queued"
call allowed GET "$r/actions/runs?status=in_progress"
call allowed GET "$r/actions/runs?status=success&per_page=1"
run_id="$(json '.workflow_runs[0].id // empty')"
if [[ -n "$run_id" ]]; then
  call allowed GET "$r/actions/runs/$run_id"
  call allowed GET "$r/actions/runs/$run_id/jobs?filter=all"
  job_id="$(json '.jobs[0].id // empty')"
  if [[ -n "$job_id" ]]; then
    call allowed GET "$r/actions/jobs/$job_id"
    call_redirect "$r/actions/jobs/$job_id/logs"
  fi
else
  fail "no successful run in $repo to read a run, its jobs and a job's log from"
fi

echo "# Administration: read (gates' status, runners without a job)"
call allowed GET "$r/actions/runners"

echo "# Administration: write (gates, one-time runners)"
call allowed POST "$r/actions/runners/registration-token"
call allowed POST "$r/actions/runners/remove-token"
call allowed POST "$r/actions/runners/generate-jitconfig" \
  -f name="permission-check-$(date +%s)" -F runner_group_id=1 -f 'labels[]=backyard-permission-check'
created_runner="$(json '.runner.id // empty')"
if [[ -n "$created_runner" ]]; then
  call allowed GET "$r/actions/runners/$created_runner"
  call allowed DELETE "$r/actions/runners/$created_runner"
  if [[ "$last_status" == 204 ]]; then created_runner=""; fi
fi

echo "# Secrets: read and write (RUNNER_STATUS_TOKEN)"
call allowed GET "$r/actions/secrets/public-key"
created_secret=true
if printf 'placeholder, not a secret' | gh secret set "$secret" --repo "$repo" >/dev/null 2>&1; then
  echo "ok   set $secret with gh secret set (public key, then PUT)"
else
  echo "FAIL set $secret with gh secret set"
  fail "gh secret set $secret"
fi
call allowed GET "$r/actions/secrets/$secret"
call allowed DELETE "$r/actions/secrets/$secret"
if [[ "$last_status" == 204 ]]; then created_secret=false; fi

echo "# Actions: write (cancel an untrusted run; cancel and re-run on drain)"
before="$(gh api "$r/actions/workflows/$workflow/runs?per_page=1" --jq '.workflow_runs[0].id // 0' 2>/dev/null || echo 0)"
dispatched=true
waited=0
call allowed POST "$r/actions/workflows/$workflow/dispatches" -f ref="${default_branch:-main}"
if [[ "$last_status" != 204 ]]; then dispatched=false; fi
while [[ "$dispatched" == true && -z "$started_run" ]] && ((waited++ < 15)); do
  sleep 2
  latest="$(gh api "$r/actions/workflows/$workflow/runs?per_page=1" --jq '.workflow_runs[0].id // 0' 2>/dev/null || echo 0)"
  if [[ "$latest" != 0 && "$latest" != "$before" ]]; then
    started_run="$latest"
    dispatched=false
  fi
done
if [[ -n "$started_run" ]]; then
  call allowed POST "$r/actions/runs/$started_run/cancel"
  wait_completed || fail "run $started_run not completed 30 s after the first cancel"
  call allowed POST "$r/actions/runs/$started_run/rerun"
  sleep 4
  call allowed POST "$r/actions/runs/$started_run/cancel"
  if wait_completed; then
    started_run=""
  else
    fail "run $started_run not completed 30 s after the second cancel"
  fi
fi

echo "# Not granted: these must be refused"
call refused GET "$r/contents/"
call refused GET "$r/actions/variables"

finished=true
