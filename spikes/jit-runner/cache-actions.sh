#!/usr/bin/env bash
# Spike for issue #10 (throwaway): put actions into the cache volume, so a
# job's runner copies them from there instead of downloading them from GitHub
# in "Set up job".
#
# Usage: spikes/jit-runner/cache-actions.sh <volume> <owner/repo@commit SHA>...
#   for example: cache-actions.sh backyard-cache \
#     actions/checkout@fbc6f3992d24b796d5a048ff273f7fcc4a7b6c09
#
# The job log's "Set up job" lists each action with its commit SHA ("Download
# action repository 'actions/checkout@v5' (SHA:...)"). The runner looks for
# $ACTIONS_RUNNER_ACTION_ARCHIVE_CACHE/<owner>_<repo>/<SHA>.tar.gz (the image
# sets it to ~/.cache/actions) and only reads that folder, never fills it.
#
# Environment:
#   IMAGE  default backyard-runner:spike (any image with a runner user works)

set -euo pipefail

readonly IMAGE="${IMAGE:-backyard-runner:spike}"

(($# >= 2)) || {
  echo "Usage: $0 <volume> <owner/repo@commit SHA>..." >&2
  exit 1
}

volume="$1"
shift

for action in "$@"; do
  repo="${action%@*}"
  sha="${action#*@}"
  [[ "$sha" =~ ^[0-9a-f]{40}$ ]] || {
    echo "$action: needs a full commit SHA after @" >&2
    exit 1
  }
  file="actions/${repo/\//_}/$sha.tar.gz"
  # The same archive GitHub serves the runner: a tarball of the commit with
  # one top folder. Written to a temporary name and then renamed, so a job
  # that starts meanwhile never sees half an archive.
  gh api "repos/$repo/tarball/$sha" |
    docker run --rm --interactive --volume "$volume:/home/runner/.cache" "$IMAGE" \
      bash -c 'mkdir -p "$(dirname "$1")" && cat >"$1.tmp" && mv "$1.tmp" "$1"' _ "/home/runner/.cache/$file"
  echo "Cached $repo@$sha as ~/.cache/$file"
done
