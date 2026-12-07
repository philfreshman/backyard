#!/usr/bin/env bash
# Checks a built Docker-in-Docker image the way the app uses it (see "Docker"
# in docs/overview.md): started with --privileged, its Docker answers on a
# socket in a shared volume within ANSWER_TIMEOUT seconds and runs as uid
# 1001, the job image's `runner` user, and a port that a container in that
# Docker publishes is reachable on localhost from a second container that
# shares the dind container's network, as the job container does. CI runs it
# on every build before anything is pushed; locally:
#   images/dind-rootless/smoke-test.sh backyard-dind-rootless:local
set -euo pipefail

image="${1:?usage: smoke-test.sh <image>}"

# The job image's `runner` user.
readonly RUNNER_UID=1001
# Rootless Docker took about 2 s to answer in the milestone 2 spike.
readonly ANSWER_TIMEOUT=15
# The folder that holds only the dind container's socket, shared with the
# job container through a volume, and rootless Docker's private runtime
# folder; the same paths as spikes/jit-runner/poll.sh.
readonly SOCKET_DIR=/backyard-docker
readonly RUNTIME_DIR=/tmp/backyard-runtime
readonly PORT=8080

prefix="backyard-smoke-test-$$"
owner="$prefix-owner"
dind="$prefix-dind"
probe="$prefix-probe"
socket_volume="$prefix-socket"
probe_output="$(mktemp)"

# --volumes also removes the dind container's anonymous volume, which holds
# the images and containers of its Docker. Removing the probe container also
# ends the `docker run` that waits for it.
cleanup() {
  docker rm --force --volumes "$owner" "$probe" "$dind" >/dev/null 2>&1 || true
  docker volume rm "$socket_volume" >/dev/null 2>&1 || true
  rm -f "$probe_output"
}
trap cleanup EXIT
# Without these, bash would die from the signal and skip the EXIT trap.
trap 'exit 130' INT
trap 'exit 143' TERM

fail() {
  echo "::error::$1" >&2
  exit 1
}

# The dind container's last log lines, then the failure.
fail_with_dind_logs() {
  docker logs --tail 30 "$dind" >&2 || true
  fail "$1"
}

# The volume that will hold the socket belongs to the user Docker runs as, as
# the app creates it.
docker volume create "$socket_volume" >/dev/null
timeout 60 docker run --rm --name "$owner" --user root --volume "$socket_volume:$SOCKET_DIR" \
  --entrypoint chown "$image" "$RUNNER_UID:$RUNNER_UID" "$SOCKET_DIR"

started=$SECONDS
docker run --detach --privileged --name "$dind" \
  --env "XDG_RUNTIME_DIR=$RUNTIME_DIR" \
  --volume "$socket_volume:$SOCKET_DIR" \
  "$image" dockerd-entrypoint.sh dockerd --host="unix://$SOCKET_DIR/docker.sock" >/dev/null

until timeout 5 docker exec "$dind" docker --host "unix://$SOCKET_DIR/docker.sock" info >/dev/null 2>&1; do
  if [ "$(docker inspect --format '{{.State.Running}}' "$dind")" != true ]; then
    fail_with_dind_logs "The dind container of $image exited before its Docker answered (its log is above). \"bind: permission denied\" on the socket means its Docker does not run as uid $RUNNER_UID; \"fork/exec /proc/self/exe: operation not permitted\" means the host restricts user namespaces (see README.md)."
  fi
  if ((SECONDS - started >= ANSWER_TIMEOUT)); then
    fail_with_dind_logs "The Docker of $image did not answer within ${ANSWER_TIMEOUT}s."
  fi
  sleep 0.2
done
echo "Docker answered after $((SECONDS - started))s."

# The uid of the dockerd process, as the dind container sees it. rootlesskit
# runs it in a user namespace where it is root, so only this shows the uid
# its files belong to outside.
# shellcheck disable=SC2016 # The dind container's shell expands it.
dockerd_uid="$(timeout 10 docker exec "$dind" sh -c 'stat -c %u "/proc/$(pidof -s dockerd)"')"
if [ "$dockerd_uid" != "$RUNNER_UID" ]; then
  fail "The Docker of $image runs as uid $dockerd_uid, not $RUNNER_UID."
fi
echo "Docker runs as uid $dockerd_uid."

# The second container, like the job container: it shares the dind
# container's network and reaches its Docker through the socket volume. It
# starts a container that publishes a port and asks that port on localhost,
# until it answers, the container has exited or 20 tries have failed. The
# started container's image is busybox, taken from the image under test and
# imported into its Docker, so the test downloads nothing. It runs in the
# background so that INT and TERM interrupt `wait` at once and the EXIT trap
# removes the containers.
timeout 120 docker run --rm --interactive --name "$probe" \
  --network "container:$dind" \
  --volume "$socket_volume:$SOCKET_DIR" \
  --env "DOCKER_HOST=unix://$SOCKET_DIR/docker.sock" \
  --env "PORT=$PORT" \
  --entrypoint sh "$image" -s >"$probe_output" <<'CHECKS' &
set -eu
tar -C / -cf - bin/busybox lib/ld-musl-*.so.1 | docker image import - backyard-smoke-test/busybox >/dev/null
docker run --detach --name listener --publish "$PORT:$PORT" backyard-smoke-test/busybox \
  /bin/busybox nc -lk -p "$PORT" -e /bin/busybox echo published >/dev/null
for _ in $(seq 20); do
  if reply="$(nc -w 1 localhost "$PORT" </dev/null 2>/dev/null)" && [ -n "$reply" ]; then
    echo "$reply"
    exit 0
  fi
  if [ "$(docker inspect --format '{{.State.Running}}' listener)" != true ]; then
    echo "nothing: the container with the published port has exited"
    exit 0
  fi
  sleep 0.2
done
echo "nothing"
CHECKS
if ! wait "$!"; then
  fail "The second container could not start a container with a published port in the Docker of $image."
fi
port_reply="$(cat "$probe_output")"
if [ "$port_reply" != published ]; then
  fail "A port published in the Docker of $image is not reachable on localhost from a container in its network (reply: $port_reply)."
fi
echo "A port published in its Docker answers on localhost in its network."
echo "The image $image runs rootless Docker as uid $RUNNER_UID, and its published ports reach the job's network."
