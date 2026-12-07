#!/usr/bin/env bash
# Checks a built job image: bun, Node and the runner start, at the versions
# the Dockerfile pins, and `oven-sh/setup-bun` finds bun where it looks.
# CI runs it on every build before anything is pushed; locally:
#   images/runner/smoke-test.sh backyard-runner:local
set -euo pipefail

image="${1:?usage: smoke-test.sh <image>}"
dockerfile="$(dirname "$0")/Dockerfile"

# The version an `ARG <NAME>=` line of the Dockerfile pins.
pinned() {
  sed -n "s/^ARG $1=//p" "$dockerfile"
}

# One container runs every check, named so the trap can remove it when the
# run is stopped or times out before `--rm` does.
container="backyard-smoke-test-$$"
trap 'docker rm --force "$container" >/dev/null 2>&1 || true' EXIT

expected="$(printf '%s\n' \
  "runner $(pinned RUNNER_VERSION)" \
  "node v$(pinned NODE_VERSION)" \
  "bun $(pinned BUN_VERSION)" \
  "setup-bun bun $(pinned BUN_VERSION)" \
  "user runner")"

# The checks run in the image's bash, read from stdin.
actual="$(timeout 120 docker run --rm --interactive --name "$container" "$image" bash -s <<'CHECKS'
set -euo pipefail
# The base image sends the runner's trace to stdout; only the version here.
echo "runner $(ACTIONS_RUNNER_PRINT_LOG_TO_STDOUT= /home/runner/bin/Runner.Listener --version)"
echo "node $(node --version)"
echo "bun $(bun --version)"
echo "setup-bun bun $(~/.bun/bin/bun --version)"
echo "user $(id --user --name)"
CHECKS
)"

if [ "$actual" != "$expected" ]; then
  echo "::error::The image $image does not start what the Dockerfile pins." >&2
  diff <(echo "$expected") <(echo "$actual") >&2 || true
  exit 1
fi
echo "$actual"
echo "The image $image starts bun, Node and the runner at the pinned versions."
