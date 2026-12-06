#!/usr/bin/env bash
# Spike for issue #12 (throwaway): what a job with Docker access can reach on
# the Mac. Every check only reads, and lists names or counts, not contents.
#
# Usage: spikes/docker-access/reach.sh socket|dind|dind-rootless
#
#   socket         as a job that has the Mac's Docker socket
#                  (DOCKER_ACCESS=socket or socket-host in
#                  spikes/jit-runner/poll.sh)
#   dind           as a job that has its own Docker-in-Docker container
#                  (DOCKER_ACCESS=dind); the script starts one and removes it
#   dind-rootless  the same with rootless Docker-in-Docker
#                  (DOCKER_ACCESS=dind-rootless)
#
# The checks: which containers, images and volumes Docker shows; whether
# another repo's cache volume (CACHE_VOLUME, default backyard-cache) can be
# read; whether a container can mount the Mac's folders, the whole home
# folder included; and whether a privileged container can start, and from it
# read the Docker VM's disk (raw and by mounting it) and mount the Mac's files
# without any volume option. Mounts are read-only.
#
# Environment:
#   IMAGE         default backyard-runner:spike-d
#   DIND_IMAGE    default docker:29.10.1-dind
#   DIND_ROOTLESS_IMAGE  default backyard-spike-dind-rootless, built by
#                 spikes/docker-access/build-dind-rootless.sh
#   CACHE_VOLUME  default backyard-cache

set -euo pipefail

readonly IMAGE="${IMAGE:-backyard-runner:spike-d}"
readonly DIND_IMAGE="${DIND_IMAGE:-docker:29.10.1-dind}"
readonly DIND_ROOTLESS_IMAGE="${DIND_ROOTLESS_IMAGE:-backyard-spike-dind-rootless}"
readonly CACHE_VOLUME="${CACHE_VOLUME:-backyard-cache}"
readonly DIND="backyard-spike-reach-dind"

# The docker command the job would use.
job_docker=(docker)

fail() {
  echo "$*" >&2
  exit 1
}

check() {
  local what="$1"
  shift
  if output="$("$@" 2>&1)"; then
    printf 'yes  %s: %s\n' "$what" "$(tr '\n' ' ' <<<"$output" | cut -c1-120)"
  else
    printf 'no   %s: %s\n' "$what" "$(tail -1 <<<"$output" | cut -c1-120)"
  fi
}

start_dind() {
  docker run --detach --privileged --name "$DIND" "$DIND_IMAGE" >/dev/null
  until docker exec "$DIND" docker info >/dev/null 2>&1; do sleep 0.1; done
  job_docker=(docker exec "$DIND" docker)
}

# Rootless Docker keeps its socket in XDG_RUNTIME_DIR.
start_rootless_dind() {
  local socket=/tmp/backyard-docker/docker.sock
  docker run --detach --privileged --name "$DIND" --env XDG_RUNTIME_DIR=/tmp/backyard-docker \
    "$DIND_ROOTLESS_IMAGE" dockerd-entrypoint.sh dockerd --host="unix://$socket" >/dev/null
  until docker exec "$DIND" docker --host "unix://$socket" info >/dev/null 2>&1; do sleep 0.1; done
  job_docker=(docker exec "$DIND" docker --host "unix://$socket")
}

remove_dind() {
  docker rm --force --volumes "$DIND" >/dev/null 2>&1 || true
}

# A small image to run the checks in: the job image where the Mac's Docker
# runs them, busybox inside dind, which starts with no images.
check_image() {
  if [[ "${job_docker[*]}" == docker ]]; then
    echo "$IMAGE"
  else
    "${job_docker[@]}" pull --quiet busybox:1.37 >/dev/null
    echo busybox:1.37
  fi
}

main() {
  local mode="${1:-}" image user
  user="$(id -un)"
  case "$mode" in
    socket) ;;
    dind)
      trap remove_dind EXIT
      start_dind
      ;;
    dind-rootless)
      trap remove_dind EXIT
      start_rootless_dind
      ;;
    *) fail "Usage: $0 socket|dind|dind-rootless" ;;
  esac
  image="$(check_image)"

  check "containers it lists (all states)" sh -c "${job_docker[*]} ps --all --quiet | wc -l"
  check "images it lists" sh -c "${job_docker[*]} image ls --quiet | wc -l"
  check "volumes it lists" sh -c "${job_docker[*]} volume ls --quiet | wc -l"
  check "another repo's cache volume exists" \
    "${job_docker[@]}" volume inspect --format '{{.Name}}' "$CACHE_VOLUME"
  check "Mac home folder through a bind mount" \
    "${job_docker[@]}" run --rm --volume "/Users/$user:/home-folder:ro" "$image" \
    sh -c 'ls -A /home-folder | wc -l'
  check "privileged container starts" \
    "${job_docker[@]}" run --rm --privileged --user 0 "$image" true
  check "privileged container sees the Docker VM's disks" \
    "${job_docker[@]}" run --rm --privileged --user 0 "$image" sh -c 'ls /dev | grep -E "^vd" | tr "\n" " "'
  # The disk that holds the Mac Docker's images and volumes. Reading the raw
  # device needs no mount, so both are checked.
  check "privileged container reads the Mac Docker's volumes disk raw" \
    "${job_docker[@]}" run --rm --privileged --user 0 "$image" \
    sh -c 'head -c 4096 /dev/vdb1 | wc -c | grep -qx 4096 && echo "read 4096 bytes"'
  check "privileged container mounts the Mac Docker's volumes disk" \
    "${job_docker[@]}" run --rm --privileged --user 0 "$image" \
    sh -c "mkdir -p /d && mount -o ro /dev/vdb1 /d && ls -d /d/docker/volumes/$CACHE_VOLUME && umount /d"
  # OrbStack shares the whole Mac file system with its VM as the virtiofs tag
  # `mac`. A privileged container can mount it itself, read-only here, without
  # any volume option, also from inside a dind container.
  check "privileged container mounts the Mac file system itself" \
    "${job_docker[@]}" run --rm --privileged --user 0 "$image" \
    sh -c "mkdir -p /m && mount -t virtiofs -o ro mac /m && ls -d /m/Users/$user && umount /m"
}

main "$@"
