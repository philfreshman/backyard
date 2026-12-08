#!/usr/bin/env bash
# Spike for issue #10 (throwaway): how long each job of a workflow run waited
# and ran, for every attempt of the run (a re-run is a new attempt).
#
# Usage: spikes/jit-runner/job-times.sh <owner/repo> <run id>...
#
# Prints one tab-separated line per job: run, attempt, job name, runner,
# conclusion, waited (seconds from "queued" to "started": GitHub's created_at
# and started_at of the job), ran (started_at to completed_at) and each step's
# seconds. A last line per attempt, "whole run", is the first job's queued
# time to the last job's completed time: how long the suite took from the
# moment its jobs were queued, with the jobs running side by side.
#
# GitHub's job times are whole seconds.

set -euo pipefail

(($# >= 2)) || {
  echo "Usage: $0 <owner/repo> <run id>..." >&2
  exit 1
}

repo="$1"
shift

for run_id in "$@"; do
  attempts="$(gh api "repos/$repo/actions/runs/$run_id" --jq '.run_attempt')"
  for ((attempt = 1; attempt <= attempts; attempt++)); do
    gh api "repos/$repo/actions/runs/$run_id/attempts/$attempt/jobs?per_page=100" |
      jq -r --arg run "$run_id" --arg attempt "$attempt" '
        def secs: fromdateiso8601;
        def span(a; b): if a and b then (b | secs) - (a | secs) else null end;
        .jobs
        | (.[] | [$run, $attempt, .name, .runner_name, .conclusion,
            span(.created_at; .started_at), span(.started_at; .completed_at),
            ([.steps[] | "\(.name)=\(span(.started_at; .completed_at))"] | join(", "))]
          | @tsv),
          ([$run, $attempt, "whole run", "-", "-", "-",
            span(min_by(.created_at).created_at; max_by(.completed_at).completed_at), "-"]
          | @tsv)'
  done
done
