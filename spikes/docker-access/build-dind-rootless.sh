#!/usr/bin/env bash
# Spike for issue #12 (throwaway): build a rootless Docker-in-Docker image
# whose Docker runs as uid 1001, the job image's `runner` user.
#
# Usage: spikes/docker-access/build-dind-rootless.sh [tag]
#
# The job container and the dind container share the runner's work folder (a
# volume), and Docker creates the folders the runner mounts into `container:`
# jobs there. As uid 1000 (the user of docker's own rootless image) it may
# not, and those jobs fail with "mkdir /home/runner/_work/_actions: permission
# denied". As 1001 it owns them, and what a `container:` job writes as its
# root belongs to the runner too.
#
# The Dockerfile is inline, so Renovate does not pick up this throwaway image.
#
# Environment:
#   DIND_ROOTLESS_BASE  default docker:29.10.1-dind-rootless

set -euo pipefail

readonly TAG="${1:-backyard-spike-dind-rootless}"
readonly BASE="${DIND_ROOTLESS_BASE:-docker:29.10.1-dind-rootless}"

docker build --tag "$TAG" - <<DOCKERFILE
FROM $BASE
USER root
RUN sed -i 's/^rootless:x:1000:1000:/rootless:x:1001:1001:/' /etc/passwd \
    && sed -i 's/^rootless:x:1000:/rootless:x:1001:/' /etc/group \
    && chown -R 1001:1001 /home/rootless \
    && install -d -o 1001 -g 1001 /home/runner /home/runner/.cache /home/runner/.cache/tool-cache
USER rootless
DOCKERFILE
