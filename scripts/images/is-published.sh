#!/usr/bin/env bash
# Prints `true` when GHCR already has the tag, `false` when it does not, and
# fails on any other answer. The image workflow publishes only a tag that is
# not there yet, so a published tag never changes.
#
# Arguments: the image's repository on GHCR (owner/name) and the tag.
# GITHUB_TOKEN, from the environment, signs in; GHCR answers 404, not
# "denied", for a package that does not exist yet (tested from a workflow in
# backyard-test).
set -euo pipefail

repository="${1:?usage: is-published.sh <owner/name> <tag>}"
tag="${2:?usage: is-published.sh <owner/name> <tag>}"
github_token="${GITHUB_TOKEN:?GITHUB_TOKEN is not set}"

# Both tokens go to curl on stdin, never on its command line, where any
# process on the machine could read them.
token=$(
  curl --silent --show-error --fail --max-time 30 --config - \
    "https://ghcr.io/token?scope=repository:$repository:pull" \
    <<<"user = \"x:$github_token\"" |
    jq --exit-status --raw-output .token
)

# A request that fails outright writes 000, which the case below reports.
status=$(
  curl --silent --show-error --max-time 30 --head --config - \
    --header 'Accept: application/vnd.oci.image.index.v1+json, application/vnd.oci.image.manifest.v1+json, application/vnd.docker.distribution.manifest.list.v2+json, application/vnd.docker.distribution.manifest.v2+json' \
    --output /dev/null --write-out '%{http_code}' \
    "https://ghcr.io/v2/$repository/manifests/$tag" \
    <<<"header = \"Authorization: Bearer $token\""
) || true

case "$status" in
  200) echo true ;;
  404) echo false ;;
  *)
    echo "::error::GHCR answered $status for $repository:$tag, so it is not clear whether the tag is published." >&2
    exit 1
    ;;
esac
