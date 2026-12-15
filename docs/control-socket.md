# The control socket

Part of Backyard's design docs; the [index in overview.md](overview.md#index) lists every section and the file that holds it.

The running app answers the CLI on a Unix socket, `backyard.sock` in its data folder (`packages/core/src/app/control/socket-server.ts`). The CLI finds it the way the app finds the data folder: `BACKYARD_DATA_FOLDER` when set, else `~/Library/Application Support/backyard/backyard.sock`. When the socket is missing or nobody answers on it, the app is not running.

- **Only my user can reach it.** Before it listens, the app makes the data folder if it is missing, checks that it is a real folder (not a link) owned by my user, and sets it to mode 0700, also when the socket then cannot start; then it sets the socket to 0600. No other user can reach the socket at any moment, because the folder is closed before the socket exists. Every process of my user can, as it can run the CLI: the socket gives the control the CLI has, never a token.
- **At most 103 bytes of path.** macOS keeps a socket's path in 104 bytes, the last for the closing zero. The app refuses a longer path (a deep `BACKYARD_DATA_FOLDER`) with an error that names its length, rather than Node's bare `EINVAL`.
- **A crash leaves the file behind.** On start, a socket file that nobody answers on within 1 s is removed and served anew. A socket another app answers on is left alone, and so is a file that is not a socket: the app logs why and runs without the socket. Quitting removes the file.
- **One message per connection.** A client sends one message as a line of JSON (a newline, or closing its side, ends it) and gets one line back: `{"ok":true,"result":…}` or `{"ok":false,"error":{"code":…,"message":…}}`; then the app closes the connection. After `subscribe`, a line `{"event":…}` follows for every event of core, until either side closes (the window gets these events from the main process instead, and IPC refuses `subscribe`); a client that ended `subscribe` by closing its side gets the answer, and the stream ends at once.
- **Limits.** A message is at most 64 KB; a longer one is answered `too-large` and the rest is not read. A client has 10 s in all to send its message, however slowly it trickles in, and 10 s to read its answer; the time core needs for a change does not count. An event stream that falls more than 1 MB behind, because its client does not read, is cut off, so a stuck client cannot make the app hold every event. At most 32 clients are served at once. On quit the app closes the socket before it stops core, so no change comes in while core stops: a client that has not sent its message yet is answered `not-running`, the others get their answer, and every connection is cut off after 2 s, within the 30 s the quit may take.

| Message | Fields | Answers |
|---|---|---|
| `status` | | Core's state (`starting`, `running`, `failed` with why, `stopping`), whether Backyard is paused, whether Docker is ready, the job image and the Docker-in-Docker image with their tags, how many jobs run and wait, the settings, whether the app starts at login, and each repo with its gate's state and, when its `RUNNER_STATUS_TOKEN` secret could not be set the last time, why. While `starting`, the settings are the defaults and the repo list is empty until core has read its files |
| `list-jobs` | | The job containers that run, with their repo, since when, their job once it has one and the job's steps as GitHub's jobs list showed them at the last poll (each with its state, result, start and end), and the waiting jobs in the order they will start: the same jobs `status` counts, so without those of paused repos and those a runner was just started for |
| `job-log` | `container`, `from` (a byte, default 0) | The whole lines of the log of the job that container runs or ran, as Backyard copies it into `logs/<container>.log`, from byte `from` on, at most about 1 MB of them, and `next`, the byte the next `job-log` starts at. A line still being written comes with a later `job-log`, and a log not written yet, or deleted, has no lines. The window asks again with `next` to follow a running job's log |
| `list-history` | `repo`, `result` (`passed`, `failed` or `cancelled`), `place` (`mac` or `github`) and `container` (a job container's name), each optional; `limit` (1 to 200, default 50), `offset` (default 0) | A page of the finished jobs from the history, newest first: those that match every filter given (for `container`, the job whose log is that container's), skipping the `offset` newest, at most `limit`, each with its result, where it ran and why, how long it waited and ran, and its log file; how many jobs match; and every repo the history holds jobs of, whatever the filters, for the History screen's repo filter. SQLite filters and pages, so the window never loads the whole history. The Jobs screen's recent results, the History screen and the job detail ask for it |
| `add-repo` | `repo` (`owner/name`), `dockerAccess` (default false) | The repo. Sets its `RUNNER_STATUS_TOKEN` secret, registers its gate and adds it to `repos.json`; needs the `RUNNER_STATUS_TOKEN` value set first |
| `remove-repo` | `repo` | `null`. Stops its runners that have no job, removes its gate and its registration, and drops it from `repos.json`; its running jobs finish |
| `pause`, `resume` | `repo` (optional) | `null`. With a repo: that repo, kept in `repos.json`. Without: Backyard as a whole, in memory only (open, #76): no new runner starts and every gate goes offline; running jobs finish, and so does a runner started a moment before for a waiting job, which still takes it |
| `set-docker-access` | `repo`, `dockerAccess` | `null`. Turns Docker access of that repo on or off (see ["Docker"](docker.md#docker)), kept in `repos.json`, for its jobs that start from then on: its runners that have not taken a job yet stop, as they started with the old access, and a job that runs keeps what it started with. The Repos screen's switch and `backyard docker-access` send it |
| `cancel-run` | `repo`, `runId` | `null`. Cancels that workflow run on GitHub, every job of it, because GitHub cancels only whole runs; a job of it that runs on the Mac ends as its runner gets the cancel. The job detail's "cancel run" sends it |
| `clear-cache` | `repo` | `null`. Removes the repo's cache volume (see ["Docker"](docker.md#docker)), so its next job starts with an empty one. Refused with `cache-in-use` while a job of the repo runs, as its container uses the volume; a job that starts afterwards gets a new, empty volume |
| `set-settings` | `settings`: any of the groups `capacity`, `app`, `github`, `logs`, each with any of its fields | Every setting, after the change. The others keep their values |
| `set-start-at-login` | `startAtLogin`: true or false | `null`. Turns the app's login item on or off (see "Backyard app" in [app.md](app.md)); answers while core starts too, as core keeps nothing of it. When macOS keeps the login item as it was, such as while it waits for my approval, answers `failed` with why |
| `set-token` | `name` (`app` or `runnerStatus`), `token`; the app's token must be fine-grained, starting with `github_pat_` (see [security.md](security.md)) | The repos whose `RUNNER_STATUS_TOKEN` could not be set, and why. Keeps the token; a new `RUNNER_STATUS_TOKEN` value goes into every repo at once, and each repo where that failed keeps why in `repos.json` until a later value is set there |
| `subscribe` | | `null`, then core's events: a gate's state, Docker ready or gone, a container started, a job finished with its history row, a stored file moved aside, an error |

A message has exactly these fields; a misspelt one is refused. A repo's name matches in any case, as on GitHub: `add-repo Me/App` is refused when `me/app` is served, and `pause ME/APP` pauses it. No answer and no event holds a token: `set-token` answers only the repos where it failed, and an error answer never repeats the message, so a token sent in a broken message does not come back.

| Error code | When |
|---|---|
| `bad-json` | The line is not JSON |
| `too-large` | The message is longer than 64 KB |
| `unknown-message` | The message has no `type`, or one not in the table above; the answer lists the known ones |
| `invalid-message` | A field is missing, wrong or unknown; the answer names each, without its value |
| `timeout` | No whole message came within 10 s |
| `not-running` | A change while core is still starting, could not start, or is stopping; `status`, `list-jobs`, `job-log`, `list-history` and `set-start-at-login` always answer |
| `unknown-repo` | The repo is not one Backyard serves |
| `repo-exists` | `add-repo` for a repo Backyard serves already |
| `no-runner-status-token` | `add-repo` before the `RUNNER_STATUS_TOKEN` value is set |
| `invalid-settings` | The settings would not fit together, such as max total jobs below max parallel jobs |
| `cache-in-use` | `clear-cache` while a job of the repo runs |
| `failed` | GitHub, Docker, a gate or a file refused; the message says which. Nothing is half done: a repo whose gate could not be registered is not added (its secret stays set), and one whose gate could not be removed, or whose removal could not be saved in `repos.json`, stays, with its gate |

Core makes the changes one after the other, in the order they came, and a quit waits for the change in flight.
