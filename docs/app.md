# Backyard app

Part of Backyard's design docs; the [index in overview.md](overview.md#index) lists every section and the file that holds it.

## Structure

- **core** (package): the logic. It runs inside Electron, which uses Node, so core uses **Node APIs only** (no `Bun.*`). Bun stays the package manager and script runner.
- **desktop** (Electron app): a standard desktop app with a Dock icon and a main window (React). The core runs in Electron's main process, so closing the window keeps Backyard running. It can start at login (setting). Until the window comes (milestone 5), it has only the Dock icon and an app menu with "Quit", and writes core's events (a gate starting, online, offline or failing, Docker ready or gone, a container started, a job finished, a stored file it could not read, an error) to the console. Only one runs per data folder: a second start says Backyard is already running and exits. Core runs the job loop (see ["The job loop"](job-flow.md#the-job-loop)), so a run from source runs the jobs of every repo in its data folder's `repos.json` on the Mac: runs from source use a scratch data folder that lists only repos whose jobs may run on the Mac, such as the private test repo. `bun run app:check` runs it on a scratch folder that lists no repo, to check the running app (see "Build and install"). If core cannot start (the runner cannot be installed, the history is from a newer Backyard), the app logs why and keeps running with its gates offline, so every job goes to GitHub, and it can still be quit normally. It serves the control socket (see ["The control socket"](control-socket.md)) from just before core starts until it quits, so the CLI can also see that core is still starting or why it could not; if the socket cannot start, the app logs why and runs without it. The main process's logic (`apps/desktop/src/main/host.ts`) takes Electron's `app` and core passed in, so it is tested without Electron.
- **cli** (`apps/cli`): the `backyard` command, which replaces fundo's `setup-ci-runner.sh`. It is a thin client of the running app: each command sends one or two messages over the control socket (see ["The control socket"](control-socket.md)), which it finds the way the app finds its data folder, and prints the answer; the logic is in `apps/cli/src/cli.ts`, which takes the socket's path, stdin, stdout and stderr passed in. When nobody answers on the socket it says Backyard is not running, names the socket and exits 1; an error answer prints the app's message and exits 1, and so do the app closing the connection without an answer, an answer the CLI's schemas do not read, and an answer that does not come in time: the CLI waits at most 10 s for `status` and `list-jobs`, and 5 min for a change, which may wait for GitHub, a runner's download or the change before it. Wrong arguments show the command's usage and exit 2.
  - `backyard status`: core's state, Docker, how many jobs run and wait against the capacity, each repo with its gate, and the running and waiting jobs (`status`, then `list-jobs`).
  - `backyard add-repo owner/name [--docker-access]`: adds the repo. When the app has no `RUNNER_STATUS_TOKEN` value yet, it asks for one, hands it to the app and adds the repo again.
  - `backyard remove-repo owner/name`, `backyard pause [owner/name]`, `backyard resume [owner/name]`: as the messages of the same names; without a repo, `pause` and `resume` act on Backyard as a whole.
  - `backyard token set [runner-status]`: stores the app's GitHub token, or with `runner-status` the `RUNNER_STATUS_TOKEN` value, which the app sets in every repo; it names each repo where that failed and exits 1.
  - **A token is never an argument**, which would stay in the shell's history: the CLI asks for it at a prompt that does not show what is typed, or reads the first line of stdin when stdin is not a terminal (`pbpaste | backyard token set`), and stops reading there, so a pipe that stays open does not hold it. `backyard token set <anything else>` is refused, and no error repeats an argument, since one given by mistake may be a token. The CLI hands a token to the app and keeps nothing.
  - It imports core's public entry only for the message schemas, `dataFolder` and `socketPath`. Core's `package.json` says `"sideEffects": false`, so the bundle leaves out the rest of core (dockerode, Octokit, SQLite): `bun build --compile` makes one file of about 90 MB, almost all of it Bun itself.

The window talks to the core through Electron's built-in messaging (IPC), the CLI through the socket. Both use the same messages, defined once as Zod schemas in core (`packages/core/src/rules/messages.ts`), and the same handlers, one per message (`packages/core/src/app/control/handlers.ts`), which know nothing of the transport.

"App running" means "Backyard available". If the app is not running, all gates are offline and everything runs on GitHub.

## Zones inside core

Three zones, like diffpack's `routes → components → lib`, enforced with fallow boundaries:

| Zone | Contains | May import |
|---|---|---|
| rules | Pure logic: capacity, queue order, when gates go on and off, which jobs a runner can take | nothing outside rules |
| adapters | GitHub (Octokit), Docker (dockerode), runner processes, storage | rules |
| app | Electron main process, CLI socket server | rules, adapters |

fallow also keeps rules pure: code in rules may not call the file system, child processes, the network, `process`, timers, the clock or randomness; time and other outside values come in as arguments. It sees calls only, not a property read such as `process.env`.

`apps/desktop` and `apps/cli` import only core's public entry (`packages/core/src/index.ts`), never a file inside a zone. Every source file belongs to a zone, so a new folder cannot slip past the rules.

Adapters are passed in, never reached globally (like diffpack's injected `Fetcher`), so tests use fakes. The GitHub adapter sits behind one interface, so a GitHub App can replace the personal token later.

## Window stack

- React 19, TanStack Router (hash history, because Electron loads local files), TanStack Query fed by IPC events, TanStack Virtual for long logs, Base UI components.
- Plain CSS with CSS variables for the terminal colours, one file per area (like nightbar and diffpack).
- JetBrains Mono from `@fontsource`.

## Build and install

- electron-vite builds the main process, preload and window; electron-builder makes `Backyard.app`. The app needs no native module: SQLite comes with Electron's Node as `node:sqlite`. The build leaves Electron's `RunAsNode` fuse on (the default), because the gates' watchdogs run with the app's own executable as Node (see ["Gate runners"](job-flow.md#gate-runners-the-mac-accepts-work-signal)).
- `bun run app:dev` runs the app from source: electron-vite bundles the main process, core included, and starts Electron. It downloads Electron's binary on first use, checked against the checksums in the `electron` package. `BACKYARD_DATA_FOLDER`, an absolute path, points it at another data folder, so a run from source can keep its repos and gates apart from the installed app's; a relative path is refused, because the script runs in `apps/desktop` and the folder would land inside the repo. Electron is pinned like every dependency: 45.4.1 so far, with Node 24.22.3, where `node:sqlite` is a release candidate as in the 45.6.1 the spike tested (see ["Storage"](storage.md#storage)).
- `bun run app:check` checks a run from source without any repo (`scripts/app-check/`): it starts `bun run app:dev` on a fresh scratch data folder in `/tmp` (so the socket's path stays short) whose `repos.json` lists no repo, waits until the control socket answers and core is running, sends `status`, `list-jobs`, `pause` and `resume`, checks the socket's and the folder's modes, quits the app with SIGTERM, and checks that the socket file is gone, that "Backyard has stopped." was logged and that no process of the run is left. It ends what is still running on every path, Ctrl+C included, and every wait has a time limit. `--keep` keeps the folder and `--data-folder <path>` reuses a kept one, where core starts in a second instead of downloading the runner again. When the shell runs another Node major than `.nvmrc`, it starts the app with nvm's newest install of that major first on `PATH`, as the pre-commit hook does, and stops before the start when nvm has none. It talks to the socket through one small interface, so the CLI can take its place. On a fresh folder the runner's download can outlast the 30 s a quit waits (see "Quitting, sleep and draining"), so a Ctrl+C then takes about 30 s, and the app logs that it did not stop in time.
- `bun run app:install` builds the app and copies it to /Applications.
- `bun run cli:install` compiles the CLI into one file with `bun build --compile` and installs it as `~/.local/bin/backyard`, or in the folder `BACKYARD_BIN_DIR` names (`apps/cli/install.sh`); it warns when that folder is not on `PATH`. Install the CLI from the same commit as the app: an answer the CLI's schemas do not read is an error that says so.
- No Apple signing or notarization (built and used on my own Mac only), no auto-update, no published app releases. The app shows the commit it was built from.

## Capacity settings

| Setting | Default | Meaning |
|---|---|---|
| Max parallel jobs | 3 | At most this many job containers run at once |
| When full | Offline | What happens when all slots are busy: Offline or Queue |
| Max total jobs (Queue mode only) | 6 | Running + waiting. Here: 3 running, 3 waiting |

Rule: the Mac accepts new work while `running + waiting < limit`. The limit is "max parallel jobs" in Offline mode and "max total jobs" in Queue mode. When the limit is reached, the app takes all gates offline. When a job finishes, the gates come back online.

In Queue mode, max total jobs must be at least max parallel jobs. A new container may start while fewer than max parallel jobs run, in either mode.

Running counts every job container, a runner that has not taken its job yet included. Waiting counts the queued jobs no runner was started for: a job stays queued on GitHub for a few seconds after its runner starts, and is not counted twice. The waiting jobs of a paused repo do not count, so one paused repo cannot keep the Mac offline for the others. When it is resumed, its jobs count again, and the gates stay offline until the Mac is back under the limit.

## Quitting, sleep and draining

- **Gates on quit.** Quitting (the menu, the Dock, Ctrl+C or SIGTERM) holds the app back until every gate it started has stopped cleanly, so GitHub shows them offline within about a second; then it quits. Job containers that run stay, and the next start adopts them (see ["The job loop"](job-flow.md#the-job-loop)). A quit during the start first lets the step in flight end (a gate's registration, the runner's download), so no step is cut off half done, and starts nothing more. A gate that does not stop is logged, and its watchdog still stops it when the app ends. The app waits at most 30 s, then quits anyway and leaves the rest to the watchdogs. Not tried yet: whether holding the quit back makes macOS cancel a logout or shutdown (#76).
- **Drain on quit.** Before quitting, the app cancels jobs that are still waiting for the Mac and re-runs their workflow runs. The re-run's pick job sees the Mac offline and uses GitHub.
- **Keep awake.** While the app has accepted jobs, it keeps the Mac from sleeping (Electron's `powerSaveBlocker`).
- A hard crash cannot drain. Waiting jobs continue when the Mac is back, or I re-run them by hand. GitHub cancels a job that waits more than 24 hours.

## Look

Terminal style: dark background, JetBrains Mono everywhere, prompt-style headings (`$ backyard status`), text glyphs for states (`▶ running`, `◷ waiting`, `✓ passed`, `✕ failed`). Mockups: [docs/mockups/](mockups/README.md), one `.dc.html` page per screen (Jobs, Job detail, History, Repos, Settings, menu bar icon). Serve the folder with a local web server to view them; opening a file directly may not run its scripts.

## Main window

Sidebar with four screens:

- **Jobs:** running and waiting jobs (repo, workflow, branch or PR, current step, duration), capacity at a glance, recent results, and an event log (gates online/offline, containers started). A job opens its **job detail**: steps with durations and the live log (follow, search, wrap, copy), plus "open on GitHub" and "cancel".
- **History:** past jobs with result, where they ran (Mac, or GitHub and why: Mac full, fork PR, drained on quit), duration, and links to logs or the GitHub run. Filters by repo, result and place.
- **Repos:** add a repo (registers its gate and sets `RUNNER_STATUS_TOKEN`), gate status, token status, Docker access per repo, pause or resume a repo. Turning Docker access on shows this warning and asks to confirm:

  > **Docker access** lets this repo's jobs start their own containers: `services:`, `container:`, Docker actions and `docker` commands. Each job gets its own Docker, deleted after the job. It cannot see or change the Mac's containers, images or volumes (other projects' or other repos'), and the containers it starts cannot reach the Mac's files. But a job can run any image and any code in it, with this repo's secrets, and its Docker runs in a privileged container that a Linux kernel bug could break out of, into the Docker VM and from there to my files. Turn it on only for repos whose workflows and dependencies I trust.
- **Settings:** capacity (max parallel jobs, Offline/Queue, max total jobs), app (start at login, menu bar icon, keep awake, drain on quit), GitHub (token, how often to check), Docker (engine, job image, Docker-in-Docker image, cache volume), logs (how many days job logs are kept, 30 by default).

## Menu bar icon (optional)

Off by default; turned on in Settings. It is a small summary, not the main UI: an icon that shows the state (idle, number of running jobs, paused, offline or error), and a menu with running and waiting jobs plus "open backyard", "pause" and "quit (drains queue)". Settings choose what the icon shows (icon only, running count, or running/waiting).

## Testing

- **Core:** Vitest through `vp test`, with fakes for GitHub, Docker and the gates' processes, files and runner downloads. The rules zone is pure logic, so most tests need no fakes at all. The gates' real process runner and files are tested against real child processes and a temporary folder: stand-in programs take the place of the runner, so no test registers a gate. The job loop is tested on these fakes and a fake clock: one job end to end, more jobs than slots, both capacity modes, Docker going away during a job, a restart with a container still running and jobs waiting, the trust check, extra runners, failed starts and a stop during a start. The log copy is tested against a temporary folder with the job's tricks: a link, a FIFO, a `pages` folder swapped for a link, too many pages, long lines. Storage is tested against a temporary folder, never the real data folder, and the history against an in-memory SQLite database. Under Node older than 24.15, `node:sqlite` prints an "experimental" warning in the tests; it still works without a flag.
- **Docker integration:** `docker.integration.test.ts` runs the Docker adapter against real Docker with the pinned Docker-in-Docker image and an image built on the pinned job image whose `run.sh` only reports what the job can reach. It runs only with `BACKYARD_DOCKER_TESTS=1`, so the pre-commit hook never starts containers on the Mac; CI's `docker` job runs it on GitHub's arm64 Ubuntu runner (`ubuntu-24.04-arm`), because both images are published for arm64 only, and sets the same kernel setting as the dind smoke test (see ["Docker"](docker.md#docker)).
- **Control socket:** each message goes through a real socket in a temporary folder to a real core on the fakes above: every message once, bad JSON, an unknown type, wrong fields, a message over 64 KB, a silent client, clients that go away, many at once, the event stream and a client that does not read it, the file's and the folder's modes, a socket left by a killed process, another app on the socket, a file that is not a socket, a path that is too long, and quitting with open connections. They never touch the real data folder.
- **CLI:** each command runs through `runCli` against a stand-in app: a socket server in a temporary folder that keeps every message and sends a set answer. The tests check the messages each command sends and what it prints, the exit codes, an error answer, the app not running, the app closing the connection without an answer, an answer the CLI cannot read, an app that does not answer in time, a token read from stdin, also from a stdin that never ends, and that a token given as an argument is refused, never repeated and never sent. The hidden prompt needs a terminal and the compiled file needs `bun build`, so both are checked by hand against `bun run app:dev`.
- **Desktop host:** the main process's logic is tested against a stand-in for Electron's `app` and a stand-in core: core starts once the app is ready, after the control socket, quitting closes the socket and waits until core has stopped or 30 s have passed, a second start exits. core's own tests check with the gates' fake that stopping it stops every gate it started, also when the stop comes during the start. Electron itself is checked with `bun run app:check` (see "Build and install"), and by hand with `bun run app:dev`.
- **Window:** Playwright opens the React window in a normal browser, with a fake core behind the messages. It does not cover Electron itself.
- **`pick-runner` action:** unit tests of its rule and its shell glue (Vitest runs the scripts, with a fake `curl` in place of GitHub), test jobs in Backyard's CI (`ci.yml`) that run the action without a token and put its answer in `runs-on`, then fundo and diffpack as the canaries: before a release pull request is merged, both run the action from the commit at the head of `development`, pinned by its full SHA, because the new `vX.Y.Z` tag exists only after the merge. The release's tag points at the merge commit on `main`, which holds the same files.

- **Images:** a pull request that changes an image, the image scripts or the build workflow builds it for arm64 and runs the image's `smoke-test.sh`; the publish workflow runs it again before every push. Vitest runs the tag and publish-check scripts in `scripts/images/` against temporary git repos and a fake `curl`.
