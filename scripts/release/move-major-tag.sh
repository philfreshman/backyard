#!/usr/bin/env bash
# Points the major tag of a new release at it: v0.1.2 moves v0, and v1.0.0
# creates v1 and leaves v0 where it was. Other repos use the pick-runner
# action as `@v0`, so they get every fix and feature of v0 but never a
# breaking change. release.yml runs this after semantic-release has pushed
# the release tag.
#
# Inputs, from the environment: RELEASE_TAG (the new tag, vX.Y.Z),
# RELEASE_SHA (the commit it points at) and GITHUB_REPOSITORY (owner/repo).
# gh reads its token from GH_TOKEN.
set -euo pipefail

release_tag="${RELEASE_TAG:-}"
release_sha="${RELEASE_SHA:?RELEASE_SHA is not set}"
repository="${GITHUB_REPOSITORY:?GITHUB_REPOSITORY is not set}"

# Only a plain release has a major tag to move. A pre-release such as
# v2.0.0-beta.1 must not move v2, and `.releaserc.json` makes none.
if ! [[ "$release_tag" =~ ^(v[0-9]+)\.[0-9]+\.[0-9]+$ ]]; then
  echo "::error::Release tag '$release_tag' is not vX.Y.Z, so no major tag moves." >&2
  exit 1
fi
major_tag="${BASH_REMATCH[1]}"

# GitHub lists every tag that starts with the name (v1 also finds v1.0.0 and
# v10), so look for the exact one. lookup_status 0: it exists, 1: it does
# not, anything else: the answer is not a list of tags.
refs=$(gh api "repos/$repository/git/matching-refs/tags/$major_tag")
lookup_status=0
jq --exit-status --arg ref "refs/tags/$major_tag" '
  if type != "array" then error("not a list of tags") end
  | any(.[]; .ref == $ref)
' <<<"$refs" >/dev/null 2>&1 || lookup_status=$?

case "$lookup_status" in
  0)
    gh api --method PATCH "repos/$repository/git/refs/tags/$major_tag" \
      -f "sha=$release_sha" -F force=true >/dev/null
    echo "Moved $major_tag to $release_tag ($release_sha)."
    ;;
  1)
    gh api --method POST "repos/$repository/git/refs" \
      -f "ref=refs/tags/$major_tag" -f "sha=$release_sha" >/dev/null
    echo "Created $major_tag at $release_tag ($release_sha)."
    ;;
  *)
    echo "::error::GitHub's answer for the tags named $major_tag is not a list of tags: $refs" >&2
    exit 1
    ;;
esac
