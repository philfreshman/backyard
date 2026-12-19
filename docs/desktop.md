# Desktop app

The desktop app (`desktop/`) links repositories to this machine and keeps it online for the
worker. Closing the window keeps it running in the tray; **Quit** in the tray menu stops it.

## First start

The app creates the device's Ed25519 key and stores its secret in the OS keychain (macOS
Keychain, Windows Credential Manager, Secret Service on Linux) under the service
`dev.backyard-ci.desktop`. The key never leaves the machine; the worker only sees the public key
and the device ID derived from it (see [linking](linking.md)).

## Linking a repository

1. **Link repository** opens the App's GitHub install page with a fresh random `state`.
2. After installing, GitHub sends you to the worker, which redirects to
   `backyard-ci://linked?…`. The OS hands that link to the running app (single instance).
3. The app accepts the link only for a `state` it generated in the last 30 minutes, and each
   `state` once. It then confirms the link with its device key and lists the installation's
   repositories.

On start the dashboard asks the worker about every link and drops the ones that were uninstalled
or moved to another device. **Unlink** removes a link on the worker and on this machine.

Links are cached in `links.json` in the app's data folder; the worker is the source of truth.

## Online status

The app keeps the WebSocket from [device connection](device-connection.md) open, pings every
20 seconds and reconnects with backoff (1 s doubling to 60 s). The tray and the dashboard show
**Online** once the worker has accepted the challenge. A device that was never linked can't
connect (the worker answers `404`) and stays offline.

## Container engine

Jobs run on a Docker-compatible engine. **Settings → Container engine** lists the engines the
app looks for, marks the ones it found, and checks the one in use by asking it for its version
(shown as **Connected** or **Not reachable** with the reason).

Sockets it looks for, in this order:

- **OrbStack** (macOS): `~/.orbstack/run/docker.sock`
- **Docker Desktop**: `~/.docker/run/docker.sock` (macOS), `~/.docker/desktop/docker.sock`
  (Linux), `\\.\pipe\docker_engine` (Windows)
- **Colima**: `~/.colima/default/docker.sock`, `~/.config/colima/default/docker.sock`
- **Podman**: `~/.local/share/containers/podman/machine/podman.sock` and `…/machine/qemu/podman.sock`
  (macOS), `$XDG_RUNTIME_DIR/podman/podman.sock`, `/run/podman/podman.sock` (Linux),
  `\\.\pipe\podman-machine-default` (Windows)
- **Docker Engine** (Linux): `/var/run/docker.sock`

**Automatic** (the default) uses the first engine found in that order. Picking an engine uses its
socket; **Custom socket** takes any path, e.g. a Podman machine socket elsewhere or a remote
engine forwarded to a local socket. The choice is saved in `settings.json` in the app's data
folder.

The app speaks Docker API 1.41 (Docker 20.10), which all of these engines accept. An engine
refuses clients that ask for a newer API than its own, so the newest version is not used.

## Images

Each job runs in a container image, chosen in this order:

1. the `image` input of the `pick` step (passed on by the worker, see [pick](pick.md));
2. the repository's default image, set next to the repository on the dashboard;
3. `ghcr.io/catthehacker/ubuntu:act-24.04`, an Ubuntu 24.04 image with the tools `ubuntu-latest`
   jobs usually expect (`ghcr.io/catthehacker/ubuntu:full-24.04` is suggested for more).

When `pick` approves a run the worker sends `prepare`, and the app pulls that image right away,
so the job doesn't wait for it. An image already on disk is not pulled again, and the same image
is never pulled twice at once. A reference without tag or digest means `:latest`.

The engine is usually shared with the user's own work, so the app remembers the images it pulled
(`images.json` in its data folder) and only ever lists and removes those. An image that was
already on disk when a run needed it is not the app's and stays.

**Settings → Images** lists those images with their sizes. The total counts layers shared
between images once per image, so the space on disk is at most that. **Prune unused** removes
the ones no container uses; they are pulled again when needed.

## Running jobs

Each job runs in its own container, created when the worker sends the job and removed when the
runner exits:

1. The image is chosen as above and pulled if it isn't on disk yet.
2. The container runs `actions/runner` (the latest release, looked up on github.com at most every
   6 hours) with the job's just-in-time config. Before that, a separate short-lived container
   from the same image downloads the release into the `backyard-ci-runners` volume, once per
   version and architecture. Only that container can write the volume; job containers mount it
   read-only, so a job can't replace the runner later jobs start. The image needs `curl` and
   `tar`, which the catthehacker images have.
3. `ACTIONS_RUNNER_HOOK_JOB_STARTED` points at a check script that compares `GITHUB_RUN_ID`,
   `GITHUB_REPOSITORY` and `GITHUB_TRIGGERING_ACTOR` with the values the worker approved. On a
   mismatch it exits 1, so the job fails before any step runs. A job without those values is
   refused before its container is created.
4. Nothing from this machine is mounted: no Docker socket and no home folder, only the runner
   cache volume (read-only). The JIT config is passed in an environment variable that is unset
   before the runner starts, so it isn't in the steps' environment. It stays in the container's
   configuration (and its init process), but it is single-use and already taken by this job's
   runner by the time a step runs.
5. When the runner exits, the container is removed and the device reports `job_finished` to the
   worker. If the runner never started (no engine, image pull failed, …) the worker re-runs the
   run on GitHub right away.

## Development settings

| Variable                 | Default                                         |
| ------------------------ | ----------------------------------------------- |
| `BACKYARD_CI_WORKER_URL` | `https://backyard-ci.philipswiezak.workers.dev` |
| `BACKYARD_CI_APP_SLUG`   | `backyard-ci` (github.com/apps/<slug>)          |

`pnpm --filter @backyard-ci/desktop tauri dev` runs the app against them. On Linux and Windows
the `backyard-ci://` scheme is registered when the app starts; on macOS it is registered by the
bundled app (`pnpm build:desktop`).
