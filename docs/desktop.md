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

## Development settings

| Variable                 | Default                                         |
| ------------------------ | ----------------------------------------------- |
| `BACKYARD_CI_WORKER_URL` | `https://backyard-ci.philipswiezak.workers.dev` |
| `BACKYARD_CI_APP_SLUG`   | `backyard-ci` (github.com/apps/<slug>)          |

`pnpm --filter @backyard-ci/desktop tauri dev` runs the app against them. On Linux and Windows
the `backyard-ci://` scheme is registered when the app starts; on macOS it is registered by the
bundled app (`pnpm build:desktop`).
