#!/usr/bin/env bash
# Spike for issue #10 (throwaway): the core loop in its smallest form. Notice
# a waiting job, ask GitHub for a one-time (JIT) runner, start a fresh
# container with it, let it take the job, remove the container.
#
# Usage: spikes/jit-runner/poll.sh <owner/repo>...
#
# Every INTERVAL seconds, for each repo:
#   1. GET /repos/{repo}/actions/runs?status=queued and ?status=in_progress.
#      A run whose first jobs already ran (like a pick job) is queued again
#      while its next jobs wait; a run is in_progress while one job runs and
#      others may still wait for a free slot, so both lists are needed.
#   2. GET /repos/{repo}/actions/runs/{id}/jobs for each of those runs. A job
#      waits for Backyard when its status is queued and its labels are only
#      `backyard`.
# Every GET is conditional: the ETag of the last answer goes out as
# If-None-Match, and a 304 ("not modified") answer reuses the stored body.
#
# For each waiting job, oldest first, while fewer than MAX_JOBS containers
# run: POST /repos/{repo}/actions/runners/generate-jitconfig with the label
# `backyard`, then `docker run` the image with that config. The runner takes
# one job and exits; the next round saves the container's log and removes it.
# A one-time runner takes any waiting job of its repo with matching labels,
# not necessarily the job that caused it. A runner whose job went away (it was
# cancelled, or another runner took it) would wait forever, so each round
# stops the runners of a repo that have no job yet, beyond its number of
# waiting jobs, once they are older than IDLE_GRACE seconds. Waiting runners
# count against MAX_JOBS like busy ones.
#
# Environment:
#   IMAGE         default backyard-runner:spike (build it from images/runner)
#   INTERVAL      seconds between rounds, default 5
#   MAX_JOBS      containers at once, default 3
#   IDLE_GRACE    seconds a runner may wait for a job before it can be
#                 stopped as extra, default 60
#   CACHE_VOLUME  a named Docker volume mounted at /home/runner/.cache.
#                 Default: none. The job image keeps bun's package cache, the
#                 runner's tool cache and the action archives there, and
#                 Playwright keeps its browsers there by default. For an image
#                 built before those settings, the script sets bun's cache
#                 and makes the folder writable itself. The spike mounts one
#                 volume for every repo, writable; the design in
#                 docs/overview.md mounts the action archives read-only and
#                 keeps the other caches per repo.
#   LOG_DIR       default ~/Library/Caches/backyard-spike/jit-runner
#   DIAG_DIR      a folder on the Mac. Default: none. When set, each container
#                 gets its own folder $DIAG_DIR/<container name>, mounted at
#                 the runner's _diag folder, where the runner writes the
#                 running job's log (see spikes/live-log/).
#   DOCKER_ACCESS how jobs reach Docker, for `services:`, `container:` and
#                 Docker actions (see spikes/docker-access/ and point 5 of
#                 "To verify" in docs/overview.md). Default: none.
#                 socket         the Mac's Docker socket, nothing else.
#                 socket-host    the Mac's socket, plus the Docker VM's
#                                network (published ports are then on
#                                localhost), a work folder at the same path
#                                on the Mac and in the container (under
#                                WORK_DIR), and the runner's externals copied
#                                to /home/runner/externals in the Docker VM,
#                                so the paths the runner hands Docker exist
#                                there.
#                 dind           a Docker-in-Docker container per job. The
#                                job container joins its network and gets its
#                                socket and the work folder through volumes;
#                                a volume with the runner's externals is
#                                mounted read-only in it. Deleted with the
#                                job, named volumes included.
#                 dind-rootless  the same with rootless Docker-in-Docker, so
#                                even a privileged container inside it is not
#                                root in the Docker VM.
#                 WARNING: with socket or socket-host, every job of every repo
#                 on the command line controls all of Docker on the Mac, and
#                 in effect runs as my Mac user. Use them only with the
#                 private test repo.
#   DIND_IMAGE    dind: default docker:29.10.1-dind. dind-rootless: default
#                 backyard-spike-dind-rootless, built by
#                 spikes/docker-access/build-dind-rootless.sh; Docker's own
#                 rootless image runs Docker as uid 1000, and `container:`
#                 jobs then fail. The uid is read from the image.
#   DIND_TIMEOUT  seconds to wait for a dind container's Docker, default 30
#   WORK_DIR      socket-host: a folder on the Mac, default $LOG_DIR/work.
#                 Each container gets $WORK_DIR/<name>.
#
# Output: one line per event on stdout and in $LOG_DIR/events.tsv (epoch
# seconds, event, repo, job, detail); each container's log in
# $LOG_DIR/containers/. Ctrl-C stops the loop, removes the containers it
# started and deletes registrations no runner used.
#
# The token comes from GH_TOKEN or `gh auth token`; it goes to curl through a
# file descriptor, never on a command line. The JIT config goes to the
# container as an environment variable, so it is not in `ps` or in this log.

set -euo pipefail

readonly IMAGE="${IMAGE:-backyard-runner:spike}"
readonly INTERVAL="${INTERVAL:-5}"
readonly MAX_JOBS="${MAX_JOBS:-3}"
readonly IDLE_GRACE="${IDLE_GRACE:-60}"
readonly CACHE_VOLUME="${CACHE_VOLUME:-}"
readonly LOG_DIR="${LOG_DIR:-$HOME/Library/Caches/backyard-spike/jit-runner}"
readonly DIAG_DIR="${DIAG_DIR:-}"
readonly DOCKER_ACCESS="${DOCKER_ACCESS:-none}"
if [[ "$DOCKER_ACCESS" == dind-rootless ]]; then
  readonly DIND_IMAGE="${DIND_IMAGE:-backyard-spike-dind-rootless}"
else
  readonly DIND_IMAGE="${DIND_IMAGE:-docker:29.10.1-dind}"
fi
readonly DIND_TIMEOUT="${DIND_TIMEOUT:-30}"
readonly WORK_DIR="${WORK_DIR:-$LOG_DIR/work}"
# A folder of the dind container that holds only its Docker socket, shared
# with the job container through a volume.
readonly DIND_SOCKET_DIR="/backyard-docker"
# Rootless Docker keeps its runtime state (rootlesskit's API socket,
# containerd's socket) here, private to the dind container.
readonly ROOTLESS_RUNTIME_DIR="/tmp/backyard-runtime"
# The job image's `docker` group; the rootful dind socket gets it.
readonly DOCKER_GID=123
# The uid rootless Docker runs as, read from DIND_IMAGE.
rootless_uid=""
readonly LABEL="backyard"
readonly SPIKE_LABEL="backyard.spike=jit-runner"
readonly API="https://api.github.com"
readonly ETAG_DIR="$LOG_DIR/etags"
readonly CONTAINER_LOG_DIR="$LOG_DIR/containers"
# Each GET adds "status rate-limit-left" here; the round sums it up. A file,
# because get_cached runs in a subshell.
readonly ROUND_FILE="$LOG_DIR/round.txt"

TOKEN="${GH_TOKEN:-$(gh auth token)}"
readonly TOKEN

# Jobs already logged as waiting, and jobs that already got a runner, so the
# next round does not start another.
declare -A seen_job=() started_for_job=()

fail() {
  echo "$*" >&2
  exit 1
}

now() {
  echo "$EPOCHREALTIME"
}

log_event() {
  local event="$1" repo="$2" job="$3" detail="${4:-}"
  local line
  line="$(now)	$event	$repo	$job	$detail"
  echo "$line" >>"$LOG_DIR/events.tsv"
  echo "$(date '+%H:%M:%S') $event $repo $job $detail"
}

auth_header() {
  printf 'Authorization: Bearer %s\n' "$TOKEN"
}

# curl with the token and the headers every call uses. The ETag depends on the
# request headers too (another Accept header gives another ETag), so every
# call sends the same ones.
github() {
  curl --silent --show-error \
    --header @<(auth_header) \
    --header 'Accept: application/vnd.github+json' \
    --header 'X-GitHub-Api-Version: 2022-11-28' \
    "$@"
}

header_value() {
  local name="$1" file="$2"
  awk -v name="$name" 'BEGIN { FS = ": " } tolower($1) == name { sub(/\r$/, "", $2); print $2 }' "$file"
}

# Conditional GET. Prints the body, from the stored copy on a 304.
get_cached() {
  local url="$1" key headers status etag
  key="$(printf '%s' "$url" | shasum | cut -c1-16)"
  headers="$ETAG_DIR/$key.headers"
  etag=""
  [[ -f "$ETAG_DIR/$key.etag" ]] && etag="$(<"$ETAG_DIR/$key.etag")"
  status="$(github --output "$ETAG_DIR/$key.new" --dump-header "$headers" \
    --write-out '%{http_code}' ${etag:+--header "If-None-Match: $etag"} "$url")"
  echo "$status $(header_value x-ratelimit-remaining "$headers")" >>"$ROUND_FILE"
  case "$status" in
    200)
      mv "$ETAG_DIR/$key.new" "$ETAG_DIR/$key.body"
      header_value etag "$headers" >"$ETAG_DIR/$key.etag"
      ;;
    304)
      rm -f "$ETAG_DIR/$key.new"
      ;;
    *)
      echo "GET $url answered $status" >&2
      rm -f "$ETAG_DIR/$key.new"
      return 0
      ;;
  esac
  cat "$ETAG_DIR/$key.body"
}

# Lines of "created_at repo job_id job_name" for every job of the repo that
# waits for the label `backyard` only.
waiting_jobs() {
  local repo="$1" status run_ids run_id
  run_ids=""
  for status in queued in_progress; do
    run_ids+="$(get_cached "$API/repos/$repo/actions/runs?status=$status&per_page=100" |
      jq -r '.workflow_runs[].id')"$'\n'
  done
  for run_id in $run_ids; do
    get_cached "$API/repos/$repo/actions/runs/$run_id/jobs?per_page=100" |
      jq -r --arg repo "$repo" --arg label "$LABEL" \
        '.jobs[] | select(.status == "queued" and (.labels | unique) == [$label])
          | "\(.created_at) \($repo) \(.id) \(.name | gsub(" "; "_"))"'
  done
}

running_containers() {
  docker ps --quiet --filter "label=$SPIKE_LABEL" | wc -l | tr -d ' '
}

prepare_cache_volume() {
  [[ -n "$CACHE_VOLUME" ]] || return 0
  docker volume create "$CACHE_VOLUME" >/dev/null
  # A new volume mounted where the image has no folder belongs to root, and
  # the runner user could not write to it. The current image has the folder,
  # so this changes nothing there.
  docker run --rm --user root --volume "$CACHE_VOLUME:/home/runner/.cache" "$IMAGE" \
    chown runner:runner /home/runner/.cache
}

cache_options() {
  [[ -n "$CACHE_VOLUME" ]] || return 0
  printf '%s\n' --volume "$CACHE_VOLUME:/home/runner/.cache" \
    --env BUN_INSTALL_CACHE_DIR=/home/runner/.cache/bun
}

# A fresh host folder per container, mounted where the runner writes its
# _diag folder.
diag_options() {
  local name="$1"
  [[ -n "$DIAG_DIR" ]] || return 0
  mkdir -p "$DIAG_DIR/$name"
  printf '%s\n' --volume "$DIAG_DIR/$name:/home/runner/_diag"
}

# The runner's work folder. socket-host needs a path that is the same on the
# Mac and in the container: the runner hands its own paths to Docker, and the
# Docker VM finds a Mac folder at its Mac path.
work_folder() {
  local name="$1"
  if [[ "$DOCKER_ACCESS" == socket-host ]]; then
    echo "$WORK_DIR/$name"
  else
    echo "_work"
  fi
}

# The group that owns the Docker socket, as a container sees it (root on
# OrbStack), so the runner user can use it.
socket_group() {
  docker run --rm --user root --volume /var/run/docker.sock:/var/run/docker.sock \
    --entrypoint stat "$IMAGE" -c %g /var/run/docker.sock
}

# A volume owned by the given user (default: the runner user). A new volume
# is owned by root.
create_owned_volume() {
  local volume="$1" owner="${2:-runner:runner}"
  docker volume create --label "$SPIKE_LABEL" "$volume" >/dev/null
  docker run --rm --user root --volume "$volume:/volume" --entrypoint chown "$IMAGE" \
    "$owner" /volume
}

# The runner's externals (the Node it runs JavaScript actions with), where
# Docker resolves the path the runner mounts into job containers.
prepare_docker_access() {
  case "$DOCKER_ACCESS" in
    none | socket) ;;
    socket-host)
      # Written into the Docker VM's own file system, outside any volume.
      docker run --rm --user root --volume /home/runner/externals:/externals \
        --entrypoint cp "$IMAGE" -a /home/runner/externals/. /externals
      ;;
    dind | dind-rootless)
      docker image inspect "$DIND_IMAGE" >/dev/null 2>&1 ||
        fail "Image $DIND_IMAGE not found. Pull it, or build it with spikes/docker-access/build-dind-rootless.sh."
      docker volume create --label "$SPIKE_LABEL" backyard-spike-externals >/dev/null
      docker run --rm --user root --volume backyard-spike-externals:/externals \
        --entrypoint cp "$IMAGE" -a /home/runner/externals/. /externals
      ;;
    *) fail "Unknown DOCKER_ACCESS: $DOCKER_ACCESS" ;;
  esac
  if [[ "$DOCKER_ACCESS" == dind-rootless ]]; then
    rootless_uid="$(docker run --rm --entrypoint id "$DIND_IMAGE" -u)"
  fi
}

# Waits until the dind container's Docker answers. Fails when the container
# has exited or DIND_TIMEOUT has passed.
wait_for_dind() {
  local name="$1" deadline=$((SECONDS + DIND_TIMEOUT))
  until docker exec "$name-dind" docker --host "unix://$DIND_SOCKET_DIR/docker.sock" info \
    >/dev/null 2>&1; do
    if [[ "$(docker inspect --format '{{.State.Running}}' "$name-dind" 2>/dev/null)" != true ]]; then
      echo "$name-dind has exited" >&2
      return 1
    fi
    if ((SECONDS >= deadline)); then
      echo "$name-dind did not answer within ${DIND_TIMEOUT}s" >&2
      return 1
    fi
    sleep 0.1
  done
}

# Starts the per-job dind container. It listens on /var/run/docker.sock,
# where the runner's `container:` jobs look for it, and on a socket in the
# shared folder for the job container.
start_dind() {
  local name="$1"
  create_owned_volume "$name-work" || return 1
  docker volume create --label "$SPIKE_LABEL" "$name-socket" >/dev/null || return 1
  docker volume create --label "$SPIKE_LABEL" "$name-docker" >/dev/null || return 1
  docker run --detach --privileged --name "$name-dind" --label "$SPIKE_LABEL-dind" \
    --volume "$name-socket:$DIND_SOCKET_DIR" \
    --volume "$name-docker:/var/lib/docker" \
    --volume "$name-work:/home/runner/_work" \
    --volume backyard-spike-externals:/home/runner/externals:ro \
    "$DIND_IMAGE" dockerd --host=unix:///var/run/docker.sock \
    --host="unix://$DIND_SOCKET_DIR/docker.sock" --group="$DOCKER_GID" >/dev/null || return 1
  wait_for_dind "$name"
}

# The same for rootless dind. Its runtime folder stays private to the dind
# container; only the socket is in the shared folder. /run/docker.sock is in
# rootlesskit's own namespace, where Docker resolves the runner's mount of
# /var/run/docker.sock.
start_rootless_dind() {
  local name="$1"
  create_owned_volume "$name-work" || return 1
  create_owned_volume "$name-socket" "$rootless_uid:$rootless_uid" || return 1
  create_owned_volume "$name-docker" "$rootless_uid:$rootless_uid" || return 1
  docker run --detach --privileged --name "$name-dind" --label "$SPIKE_LABEL-dind" \
    --env "XDG_RUNTIME_DIR=$ROOTLESS_RUNTIME_DIR" \
    --volume "$name-socket:$DIND_SOCKET_DIR" \
    --volume "$name-docker:/home/rootless/.local/share/docker" \
    --volume "$name-work:/home/runner/_work" \
    --volume backyard-spike-externals:/home/runner/externals:ro \
    "$DIND_IMAGE" dockerd-entrypoint.sh dockerd \
    --host="unix://$DIND_SOCKET_DIR/docker.sock" --host=unix:///run/docker.sock >/dev/null ||
    return 1
  wait_for_dind "$name"
}

# Starts what the job container needs before it can start. Runs in the
# loop's own shell, not in a command substitution, so a failure is seen.
start_docker_access() {
  local name="$1"
  case "$DOCKER_ACCESS" in
    socket-host) mkdir -p "$WORK_DIR/$name" ;;
    dind) start_dind "$name" ;;
    dind-rootless) start_rootless_dind "$name" ;;
  esac
}

# Options for the job container's `docker run`.
docker_access_options() {
  local name="$1"
  case "$DOCKER_ACCESS" in
    none) ;;
    socket)
      printf '%s\n' --volume /var/run/docker.sock:/var/run/docker.sock \
        --group-add "$(socket_group)"
      ;;
    socket-host)
      printf '%s\n' --volume /var/run/docker.sock:/var/run/docker.sock \
        --group-add "$(socket_group)" --network host \
        --volume "$WORK_DIR/$name:$WORK_DIR/$name"
      ;;
    dind)
      printf '%s\n' --network "container:$name-dind" \
        --volume "$name-socket:$DIND_SOCKET_DIR" \
        --env "DOCKER_HOST=unix://$DIND_SOCKET_DIR/docker.sock" \
        --volume "$name-work:/home/runner/_work"
      ;;
    dind-rootless)
      printf '%s\n' --network "container:$name-dind" \
        --volume "$name-socket:$DIND_SOCKET_DIR" \
        --env "DOCKER_HOST=unix://$DIND_SOCKET_DIR/docker.sock" \
        --group-add "$(rootless_socket_group "$name")" \
        --volume "$name-work:/home/runner/_work"
      ;;
  esac
}

# The group of rootless dind's socket, so the runner user can use it.
rootless_socket_group() {
  local name="$1"
  docker exec "$name-dind" stat -c %g "$DIND_SOCKET_DIR/docker.sock"
}

remove_docker_access() {
  local name="$1"
  case "$DOCKER_ACCESS" in
    socket-host) rm -rf "${WORK_DIR:?}/$name" ;;
    dind | dind-rootless)
      docker rm --force --volumes "$name-dind" >/dev/null 2>&1 || true
      docker volume rm "$name-work" "$name-socket" "$name-docker" >/dev/null 2>&1 || true
      ;;
  esac
}

start_runner() {
  local repo="$1" job_id="$2" job_name="$3" name response runner_id
  local -a cache=() diag=() docker_access=()
  name="backyard-jit-$job_id"
  response="$(github --fail-with-body --request POST \
    "$API/repos/$repo/actions/runners/generate-jitconfig" \
    --data "$(jq -n --arg name "$name" --arg label "$LABEL" --arg work "$(work_folder "$name")" \
      '{name: $name, runner_group_id: 1, labels: [$label], work_folder: $work}')")" ||
    {
      log_event jitconfig-failed "$repo" "$job_id" "$response"
      return 0
    }
  runner_id="$(jq -r '.runner.id' <<<"$response")"
  log_event jitconfig "$repo" "$job_id" "runner $runner_id"
  if ! start_docker_access "$name"; then
    log_event docker-access-failed "$repo" "$job_id" "$name: no Docker for the job, not started"
    remove_docker_access "$name"
    remove_registration_if_unused "$repo" "$runner_id"
    return 0
  fi
  mapfile -t cache < <(cache_options)
  mapfile -t diag < <(diag_options "$name")
  mapfile -t docker_access < <(docker_access_options "$name")
  ACTIONS_RUNNER_INPUT_JITCONFIG="$(jq -r '.encoded_jit_config' <<<"$response")" \
    docker run --detach --name "$name" \
    --label "$SPIKE_LABEL" --label "backyard.repo=$repo" \
    --label "backyard.job=$job_id" --label "backyard.runner=$runner_id" \
    --label "backyard.started=$(date +%s)" \
    --env ACTIONS_RUNNER_INPUT_JITCONFIG "${cache[@]}" "${diag[@]}" "${docker_access[@]}" \
    "$IMAGE" ./run.sh >/dev/null
  started_for_job[$job_id]="$name"
  log_event container-started "$repo" "$job_id" "$name $job_name"
}

# Docker's timestamp (UTC, to the millisecond) of the first line of the saved
# container log that contains the pattern, such as "Running job".
log_line_time() {
  local pattern="$1" file="$2" stamp
  stamp="$(grep -m1 -F "$pattern" "$file" | cut -d' ' -f1)"
  echo "${stamp:11:12}"
}

remove_registration_if_unused() {
  local repo="$1" runner_id="$2"
  # GitHub deletes a one-time runner after its job. One that is still listed
  # never took a job.
  if github --fail --output /dev/null "$API/repos/$repo/actions/runners/$runner_id" 2>/dev/null; then
    github --fail --request DELETE "$API/repos/$repo/actions/runners/$runner_id" &&
      log_event registration-removed "$repo" "-" "runner $runner_id took no job"
  fi
}

remove_container() {
  local name="$1" repo job_id runner_id exit_code log_file
  repo="$(docker inspect --format '{{index .Config.Labels "backyard.repo"}}' "$name")"
  job_id="$(docker inspect --format '{{index .Config.Labels "backyard.job"}}' "$name")"
  runner_id="$(docker inspect --format '{{index .Config.Labels "backyard.runner"}}' "$name")"
  exit_code="$(docker inspect --format '{{.State.ExitCode}}' "$name")"
  log_file="$CONTAINER_LOG_DIR/$name.log"
  docker logs --timestamps "$name" >"$log_file" 2>&1
  docker rm --force "$name" >/dev/null
  remove_docker_access "$name"
  unset "started_for_job[$job_id]"
  log_event container-removed "$repo" "$job_id" \
    "exit $exit_code; first line $(log_line_time '' "$log_file"), connected $(log_line_time 'Listening for Jobs' "$log_file"), job started $(log_line_time 'Running job' "$log_file"), job done $(log_line_time 'completed with result' "$log_file")"
  remove_registration_if_unused "$repo" "$runner_id"
}

remove_finished_containers() {
  local name
  for name in $(docker ps --all --filter "label=$SPIKE_LABEL" --filter status=exited --format '{{.Names}}'); do
    remove_container "$name"
  done
}

stop_all() {
  local name
  echo "Stopping: removing the containers this script started."
  for name in $(docker ps --all --filter "label=$SPIKE_LABEL" --format '{{.Names}}'); do
    docker stop --time 10 "$name" >/dev/null || true
    remove_container "$name"
  done
  exit 0
}

# Containers of the repo whose runner has not started a job, oldest first.
idle_runners() {
  local repo="$1" name
  docker ps --filter "label=$SPIKE_LABEL" --filter "label=backyard.repo=$repo" \
    --format '{{.Label "backyard.started"}} {{.Names}}' | sort -n |
    while read -r _ name; do
      # Not `grep -q`: it stops reading at the first match, a long log then
      # fails `docker logs` with SIGPIPE, and pipefail made a busy runner
      # look idle.
      docker logs "$name" 2>&1 | grep -F 'Running job' >/dev/null || echo "$name"
    done
}

# Stops the runners of a repo that wait beyond its waiting jobs, so their
# slots come free. A runner gets IDLE_GRACE seconds first, because a job it
# has just been given leaves the queued list before the runner logs it.
stop_extra_runners() {
  local repo="$1" waiting_count="$2" name started extra
  local -a idle=()
  mapfile -t idle < <(idle_runners "$repo")
  extra=$((${#idle[@]} - waiting_count))
  for name in "${idle[@]}"; do
    ((extra > 0)) || break
    started="$(docker inspect --format '{{index .Config.Labels "backyard.started"}}' "$name")"
    (($(date +%s) - started >= IDLE_GRACE)) || continue
    log_event runner-extra "$repo" "-" "$name waits for no job"
    docker stop --time 10 "$name" >/dev/null || true
    remove_container "$name"
    extra=$((extra - 1))
  done
}

poll_round() {
  local repo created_at job_id job_name free waiting
  : >"$ROUND_FILE"
  waiting="$(for repo in "$@"; do waiting_jobs "$repo"; done | sort)"
  for repo in "$@"; do
    stop_extra_runners "$repo" "$(grep -c " $repo " <<<"$waiting" || true)"
  done
  free=$((MAX_JOBS - $(running_containers)))
  while read -r created_at repo job_id job_name; do
    [[ -n "$job_id" && -z "${started_for_job[$job_id]:-}" ]] || continue
    if [[ -z "${seen_job[$job_id]:-}" ]]; then
      seen_job[$job_id]=1
      log_event job-waiting "$repo" "$job_id" "queued $created_at"
    fi
    ((free > 0)) || continue
    start_runner "$repo" "$job_id" "$job_name"
    free=$((free - 1))
  done <<<"$waiting"
  log_event round "-" "-" "$(awk '{ count[$1]++; left = $2 }
    END { printf "200: %d, 304: %d, other: %d, rate limit left: %s", count[200], count[304], NR - count[200] - count[304], left }' "$ROUND_FILE")"
}

main() {
  (($# > 0)) || fail "Usage: $0 <owner/repo>..."
  ((BASH_VERSINFO[0] >= 5)) || fail "Needs bash 5 or later for EPOCHREALTIME (macOS: brew install bash)."
  docker image inspect "$IMAGE" >/dev/null 2>&1 || fail "Image $IMAGE not found. Build it from images/runner first."
  mkdir -p "$ETAG_DIR" "$CONTAINER_LOG_DIR"
  prepare_cache_volume
  prepare_docker_access
  trap stop_all INT TERM
  log_event start "$*" "-" "image $IMAGE, cache volume ${CACHE_VOLUME:-none}, Docker access $DOCKER_ACCESS, every ${INTERVAL}s"
  while :; do
    remove_finished_containers
    poll_round "$@"
    sleep "$INTERVAL"
  done
}

main "$@"
