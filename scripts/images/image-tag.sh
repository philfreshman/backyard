#!/usr/bin/env bash
# Prints the tag for the image built from images/<name>/: the version of the
# image it is based on, then the number of commits on the current branch's
# own line of history (`--first-parent`: a pull request merged with a merge
# commit or squashed counts once, a rebased one once per commit) that changed
# the folder, as in 2.338.2-5. Run it from the repo root. See "Versions and
# releases" in docs/releases-and-tooling.md.
set -euo pipefail

image="${1:?usage: image-tag.sh <folder under images/>}"
folder="images/$image"
dockerfile="$folder/Dockerfile"

# The base image's version is the one `ARG <NAME>_VERSION=` before the first
# FROM, where its Renovate comment keeps it up to date. Only digits and
# dots, so the tag is a valid Docker tag and never looks like the action's
# vX.Y.Z releases.
base_version=$(awk '
  /^FROM[[:space:]]/ { exit }
  /^ARG [A-Z0-9_]+_VERSION=/ { sub(/^ARG [A-Z0-9_]+_VERSION=/, ""); print }
' "$dockerfile")
if ! [[ "$base_version" =~ ^[0-9]+(\.[0-9]+)*$ ]]; then
  echo "::error::$dockerfile needs exactly one ARG <NAME>_VERSION=<version> before its first FROM, with a version of digits and dots: the base image's version, which starts the tag." >&2
  exit 1
fi

# A shallow clone lacks the older commits, so its count would repeat a tag
# that is already published.
if [ "$(git rev-parse --is-shallow-repository)" != "false" ]; then
  echo "::error::image-tag.sh needs the full history to count the commits; check out with fetch-depth: 0." >&2
  exit 1
fi
build=$(git rev-list --count --first-parent HEAD -- "$folder/")

echo "$base_version-$build"
