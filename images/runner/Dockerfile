# The job image: GitHub's runner with bun, Node and Playwright's Linux
# dependencies, so jobs do not download them every time. See README.md.
#
# Every version below is pinned and updated by Renovate. Each `# renovate:`
# comment must sit directly above its `ARG *_VERSION=` line; any line between
# them hides the version from Renovate.

# The base image's version comes from GitHub releases, which have release
# dates for Renovate's 14-day delay (GHCR tags have none). Release tags have a
# `v`, image tags do not. See "Repo tooling" in docs/overview.md.
# renovate: datasource=github-releases depName=actions/runner extractVersion=^v(?<version>.+)$
ARG RUNNER_VERSION=2.338.2
FROM ghcr.io/actions/actions-runner:${RUNNER_VERSION}

# renovate: datasource=node-version depName=node
ARG NODE_VERSION=24.22.3
# renovate: datasource=github-releases depName=oven-sh/bun extractVersion=^bun-v(?<version>.+)$
ARG BUN_VERSION=1.4.5
# renovate: datasource=npm depName=playwright
ARG PLAYWRIGHT_VERSION=1.65.1

USER root
SHELL ["/bin/bash", "-o", "pipefail", "-c"]

# Node's official Linux builds need libatomic, which the base image lacks.
RUN apt-get update \
    && apt-get install -y --no-install-recommends libatomic1 \
    && rm -rf /var/lib/apt/lists/*

# Node from nodejs.org, checked against the release's SHA-256 list. Built for
# the machine's architecture, so the same Dockerfile also builds on x64.
RUN case "$(dpkg --print-architecture)" in \
      arm64) arch=arm64 ;; \
      amd64) arch=x64 ;; \
      *) echo "Unsupported architecture" >&2; exit 1 ;; \
    esac \
    && archive="node-v${NODE_VERSION}-linux-${arch}.tar.gz" \
    && cd /tmp \
    && curl -fsSLO "https://nodejs.org/dist/v${NODE_VERSION}/${archive}" \
    && curl -fsSL "https://nodejs.org/dist/v${NODE_VERSION}/SHASUMS256.txt" | grep " ${archive}\$" | sha256sum -c - \
    && tar -xzf "${archive}" -C /usr/local --strip-components=1 --no-same-owner \
      --exclude='*/CHANGELOG.md' --exclude='*/LICENSE' --exclude='*/README.md' \
    && rm "${archive}" \
    && node --version \
    && npm --version \
    && rm -rf /tmp/node-compile-cache

# bun from its GitHub release, checked against the release's SHA-256 list.
RUN case "$(dpkg --print-architecture)" in \
      arm64) arch=aarch64 ;; \
      amd64) arch=x64 ;; \
      *) echo "Unsupported architecture" >&2; exit 1 ;; \
    esac \
    && archive="bun-linux-${arch}.zip" \
    && release="https://github.com/oven-sh/bun/releases/download/bun-v${BUN_VERSION}" \
    && cd /tmp \
    && curl -fsSLO "${release}/${archive}" \
    && curl -fsSL "${release}/SHASUMS256.txt" | grep " ${archive}\$" | sha256sum -c - \
    && unzip -q "${archive}" \
    && install -m 0755 "bun-linux-${arch}/bun" /usr/local/bin/bun \
    && ln -s bun /usr/local/bin/bunx \
    && rm -r "${archive}" "bun-linux-${arch}" \
    && bun --version

# The system libraries Chromium needs, installed by Playwright itself so they
# match its version. Only Chromium: the browsers themselves are downloaded by
# the jobs into the shared cache volume, and Firefox or WebKit would add their
# own libraries for no current user.
RUN NPM_CONFIG_UPDATE_NOTIFIER=false npx --yes "playwright@${PLAYWRIGHT_VERSION}" install-deps chromium \
    && rm -rf /root/.npm /var/lib/apt/lists/* /tmp/node-compile-cache

# oven-sh/setup-bun uses ~/.bun/bin/bun when it is the version the job asks
# for, and only downloads bun otherwise (2 to 5 minutes from GitHub's release
# servers on the Mac). ~/.cache belongs to the runner user, so a new cache
# volume mounted there does too.
RUN install -d -o runner -g runner /home/runner/.bun /home/runner/.bun/bin /home/runner/.cache \
    && ln -s /usr/local/bin/bun /home/runner/.bun/bin/bun \
    && chown -h runner:runner /home/runner/.bun/bin/bun

# Where jobs keep what they download, all under ~/.cache so one volume holds
# it: bun's package cache, Playwright's browsers (its default on Linux), the
# runner's tool cache (where actions/setup-node and others keep the versions
# they download) and action archives. The runner looks for an action in
# <owner>_<repo>/<commit SHA>.tar.gz there before it downloads it, but never
# writes there, so the app fills it.
ENV BUN_INSTALL_CACHE_DIR=/home/runner/.cache/bun \
    RUNNER_TOOL_CACHE=/home/runner/.cache/tool-cache \
    ACTIONS_RUNNER_ACTION_ARCHIVE_CACHE=/home/runner/.cache/actions

# Keep apt's package lists (58 MB). `playwright install --with-deps` runs
# `apt-get update` even though the libraries are already here; with the lists
# in place it takes about a second instead of 5 to 40 seconds on the Mac.
RUN apt-get update

USER runner
