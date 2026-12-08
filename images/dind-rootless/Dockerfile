# The rootless Docker-in-Docker image: Docker's own rootless image, changed
# so that its Docker runs as uid 1001, the job image's `runner` user. See
# README.md.
#
# The `# renovate:` comment must sit directly above its `ARG *_VERSION=` line;
# any line between them hides the version from Renovate.
#
# The base image's version comes from Docker's GitHub releases (moby/moby,
# tagged docker-v<version>), which have release dates for Renovate's 14-day
# delay. Docker Hub has dates too, but shows a signed-out client only the
# first 1,000 of the `docker` image's tags, so Renovate gets none and would
# hold every update back. See "Repo tooling" in docs/overview.md.
# renovate: datasource=github-releases depName=moby/moby extractVersion=^docker-v(?<version>.+)$
ARG DOCKER_VERSION=29.10.1
FROM docker:${DOCKER_VERSION}-dind-rootless

USER root

# The job container shares its work folder with this container, and Docker
# creates the folders the runner mounts into `container:` jobs there. As uid
# 1000, the image's own, it may not: the work folder belongs to `runner`, and
# those jobs fail with "mkdir /home/runner/_work/_actions: permission denied".
# The runner also mounts its tool cache, /home/runner/.cache/tool-cache, into
# them, which Docker cannot create under /home as uid 1001 either, so it is
# made here. Files a `container:` job writes as its root then belong to
# `runner` too.
RUN sed -i 's/^rootless:x:1000:1000:/rootless:x:1001:1001:/' /etc/passwd \
    && sed -i 's/^rootless:x:1000:/rootless:x:1001:/' /etc/group \
    && [ "$(id -u rootless):$(id -g rootless)" = 1001:1001 ] \
    && chown -R rootless:rootless /home/rootless \
    && install -d -o rootless -g rootless /home/runner /home/runner/.cache /home/runner/.cache/tool-cache

USER rootless
