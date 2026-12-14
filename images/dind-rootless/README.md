# Docker-in-Docker image

The rootless Docker-in-Docker image, published to `ghcr.io/philfreshman/backyard-dind-rootless` for `linux/arm64`. The app starts one container from it next to each job of a repo with Docker access, and the job uses its Docker. See "Docker" and "Security" in [docs/overview.md](../../docs/overview.md).

## What is in it

- Docker's own rootless image, `docker:<version>-dind-rootless` (Alpine, with rootless Docker, the docker CLI, buildx and compose).
- Its `rootless` user changed from uid and gid 1000 to 1001, the job image's `runner` user, so Docker runs as `runner`. The job container shares its work folder with this container, and Docker creates the folders the runner mounts into `container:` jobs there; as uid 1000 it may not, and those jobs fail at "Initialize containers".
- `/home/runner/.cache/tool-cache`, owned by that user: the runner mounts its tool cache into `container:` jobs, and Docker could not create the folder under `/home` itself.

The Docker version is the `ARG DOCKER_VERSION=` line in the [Dockerfile](Dockerfile), with a `# renovate:` comment directly above it, so Renovate updates it from Docker's GitHub releases. Nothing may stand between the comment and its `ARG`.

The container must run with `--privileged`: rootless Docker needs it. How the app starts it (the socket in a shared volume, the job container in its network) is in "Docker" in the overview; `spikes/jit-runner/poll.sh` with `DOCKER_ACCESS=dind-rootless` does the same.

## Build it locally

```bash
docker build -t backyard-dind-rootless:local images/dind-rootless
images/dind-rootless/smoke-test.sh backyard-dind-rootless:local
```

`smoke-test.sh` starts the image with `--privileged` and checks that its Docker answers within 15 s, runs as uid 1001, and that a port a container in it publishes is reachable on `localhost` from a second container that shares its network, as the job container does. It downloads nothing. CI runs it on every pull request that changes this folder. On an Ubuntu 24.04 or later host (GitHub's runners), run `sudo sysctl --write kernel.apparmor_restrict_unprivileged_userns=0` first, or rootless Docker cannot start (why: "Docker" in the overview); CI does this before the test.

## Tags and publishing

`.github/workflows/publish-images.yml` publishes the image after a merge into `development` that changes this folder. Its tag is the Docker version, then a build number that counts those merges, such as `29.10.1-1`; a published tag is never pushed again. The scheme and the reasons: "Versions and releases" in [docs/overview.md](../../docs/overview.md).
