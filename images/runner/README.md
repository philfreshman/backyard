# Job image

The Docker image each job runs in, published to `ghcr.io/philfreshman/backyard-runner` for `linux/arm64`. See "The job image" in [docs/overview.md](../../docs/overview.md).

## What is in it

- GitHub's runner image, `ghcr.io/actions/actions-runner` (Ubuntu 24.04, runs as the `runner` user with passwordless `sudo`).
- Node, from nodejs.org, checked against the release's SHA-256 list.
- bun (and `bunx`), from its GitHub release, checked the same way.
- The system libraries Chromium needs for Playwright, installed by `playwright install-deps chromium`. The browser itself is not in the image: jobs download it into the shared cache volume. A job that needs Firefox or WebKit can add their libraries with `sudo npx playwright install-deps <browser>`.
- `~/.bun/bin/bun`, a link to the image's bun, so `oven-sh/setup-bun` finds the version it was asked for and downloads nothing.
- apt's package lists, so the `apt-get update` that `playwright install --with-deps` runs takes about a second.
- Every cache a job fills lives under `~/.cache` (owned by `runner`), so one Docker volume mounted there keeps them between jobs: bun's package cache (`BUN_INSTALL_CACHE_DIR`), Playwright's browsers, the runner's tool cache (`RUNNER_TOOL_CACHE`, where `actions/setup-node` and similar actions keep what they download) and action archives (`ACTIONS_RUNNER_ACTION_ARCHIVE_CACHE`, which the runner only reads; the app fills it).

Every version is an `ARG *_VERSION=` line in the [Dockerfile](Dockerfile) with a `# renovate:` comment directly above it, so Renovate updates it. Nothing may stand between the comment and its `ARG`.

The Dockerfile picks Node's and bun's downloads by the machine's architecture, so it would build for x64 too; it is published for arm64 only, the Mac's platform.

## Build it locally

```bash
docker build -t backyard-runner:local images/runner
images/runner/smoke-test.sh backyard-runner:local
```

`smoke-test.sh` checks that bun, Node and the runner start, at the versions the Dockerfile pins, as the `runner` user. CI runs it on every pull request that changes this folder.

How big the image is and how fast a container from it starts: [point 2 in docs/spikes.md](../../docs/spikes.md#point-2-job-container-start-8).

## Tags and publishing

`.github/workflows/publish-images.yml` publishes the image after a merge into `development` that changes this folder. Its tag is the runner version, then a build number that counts those merges, such as `2.338.2-5`; a published tag is never pushed again. The scheme and the reasons: "Versions and releases" in [docs/overview.md](../../docs/overview.md).
