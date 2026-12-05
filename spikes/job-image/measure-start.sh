#!/usr/bin/env bash
# Spike for issue #8 (throwaway): how long a container from the job image
# takes until the runner is ready, cold and warm.
#
# Usage: spikes/job-image/measure-start.sh [image] [runs]
#   image  default backyard-runner:spike (build it first, see images/runner/README.md)
#   runs   default 5
#
# Each run times `docker run --rm` from the moment it is started until:
#   container  a trivial command (`echo ready`) prints its line: Docker has
#              created and started the container.
#   listener   the runner's Runner.Listener prints its first log line: the
#              .NET runner process is up.
#   ready      the listener logs "Is configured": it has loaded its settings
#              and would now connect to GitHub with its registration. Without
#              a registration it stops here with "Not configured", so this is
#              the closest honest "runner ready" point that needs no token.
#
# Cold runs start from a freshly loaded image (removed, then loaded again from
# a `docker save` copy, as after a pull) with the Docker VM's page cache
# dropped, so every file is read from disk. Warm runs follow one unmeasured
# warm-up run. Other images that share the job image's layers (such as its
# base image) must be removed first, or the layers never leave Docker.
#
# Dropping the page cache runs a privileged Alpine container; it slows other
# running containers for a moment and changes nothing else.

set -euo pipefail

image="${1:-backyard-runner:spike}"
runs="${2:-5}"
cache_dropper="alpine:3.24"

if ((BASH_VERSINFO[0] < 5)); then
  echo "Needs bash 5 or later for EPOCHREALTIME (macOS: brew install bash)." >&2
  exit 1
fi
if ! docker image inspect "$image" >/dev/null 2>&1; then
  echo "Image $image not found. Build it first." >&2
  exit 1
fi

work_dir="$(mktemp -d)"
trap 'rm -rf "$work_dir"' EXIT

# Prints "<ms to first line> <ms to the first line containing $1>" for
# `docker run --rm` with the remaining arguments.
time_run() {
  local pattern="$1" start first="" matched="" line now
  shift
  start="${EPOCHREALTIME//[.,]/}"
  while IFS= read -r line; do
    now="${EPOCHREALTIME//[.,]/}"
    if [[ -z "$first" ]]; then first="$now"; fi
    if [[ -z "$matched" && "$line" == *"$pattern"* ]]; then matched="$now"; fi
  done < <(docker run --rm "$@" 2>&1)
  if [[ -z "$first" || -z "$matched" ]]; then
    echo "No line containing \"$pattern\" from: docker run --rm $*" >&2
    exit 1
  fi
  echo "$(((first - start) / 1000)) $(((matched - start) / 1000))"
}

median() {
  sort -n | awk '{ v[NR] = $1 } END { print v[int((NR + 1) / 2)] }'
}

make_cold() {
  docker image rm "$image" >/dev/null
  docker load --quiet --input "$work_dir/image.tar" >/dev/null
  docker run --rm --privileged "$cache_dropper" \
    sh -c 'sync && echo 3 > /proc/sys/vm/drop_caches'
}

# Appends one measurement of each kind to the files for $1 (cold or warm).
measure() {
  local kind="$1" container listener ready
  if [[ "$kind" == cold ]]; then make_cold; fi
  read -r container _ < <(time_run ready "$image" echo ready)
  if [[ "$kind" == cold ]]; then make_cold; fi
  read -r listener ready < <(time_run "Is configured" "$image" ./run.sh)
  echo "$container" >>"$work_dir/$kind-container"
  echo "$listener" >>"$work_dir/$kind-listener"
  echo "$ready" >>"$work_dir/$kind-ready"
  echo "  $kind: container ${container} ms, listener ${listener} ms, ready ${ready} ms"
}

report() {
  local kind="$1" metric
  for metric in container listener ready; do
    echo "  $kind $metric: median $(median <"$work_dir/$kind-$metric") ms"
  done
}

echo "Image: $image ($(docker image inspect --format '{{.Id}}' "$image"))"
echo "Saving a copy for the cold runs..."
docker save --output "$work_dir/image.tar" "$image"
docker pull --quiet "$cache_dropper" >/dev/null

echo "Cold runs:"
for ((i = 1; i <= runs; i++)); do measure cold; done

echo "Warm runs:"
time_run "Is configured" "$image" ./run.sh >/dev/null
for ((i = 1; i <= runs; i++)); do measure warm; done

echo "Medians of $runs runs:"
report cold
report warm
