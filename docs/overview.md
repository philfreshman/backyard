# Backyard — project overview

Status: draft for review (2026-12-05). Nothing is built yet.

## Goal

Backyard runs the GitHub Actions jobs of my repositories on my Mac (M3 Pro) when it is free, and lets them fall back to GitHub-hosted runners when it is not. GitHub-hosted runners are slow, and the Mac is idle while I wait for them.

It consists of a small macOS desktop app that manages the jobs, a job container image, and one GitHub Action that other repos use to decide "Mac or GitHub".

**Not part of Backyard:** a shared library of test and deploy workflows. That idea stays a separate project, factory (see "Future considerations").

## Parts

| Part | What it is |
|---|---|
| Backyard app | Standard Electron desktop app in TypeScript and React: a window with jobs, live logs, history, repos and settings, plus the logic that runs jobs in Docker containers. Optional menu bar icon |
| `pick-runner` action | A composite GitHub Action other repos use to send their jobs to the Mac or to GitHub |
| Job image | The Docker image each job runs in, published to GitHub's container registry |
| Docker-in-Docker image | Rootless Docker, one container next to each job of a repo with Docker access (see "Docker"), published to GitHub's container registry |

### Repo layout

A bun workspace (monorepo), like fundo:

```
backyard/
  actions/
    pick-runner/        # composite action used by other repos
  packages/
    core/               # TypeScript: rules, GitHub, Docker, runners, storage
  apps/
    desktop/            # Electron app: main window (React), optional menu bar icon
    cli/                # `backyard` command line tool
  images/
    runner/             # Dockerfile for the job container image
    dind-rootless/      # Dockerfile for the rootless Docker-in-Docker image
  spikes/               # throwaway scripts from the milestone 2 spike, not built into core
  .github/workflows/    # Backyard's own CI, release, image publishing, Renovate
  .github/actions/      # local actions those workflows share
  docs/
```

### Why the repo is public

Public repos can only use actions from a public repo. My repos are a mix of public and private, so Backyard has to be public. That gives two rules:

- **No secrets in Backyard.** Secrets stay in the repos that use it.
- **Backyard's own CI never runs on the Mac.**

## How a job reaches the Mac

### Pick-runner

Every workflow that wants to use the Mac starts with a short job on a GitHub-hosted runner that uses the `pick-runner` action:

```yaml
jobs:
  pick:
    runs-on: ubuntu-latest
    outputs:
      runner: ${{ steps.pick.outputs.runner }}
    steps:
      - id: pick
        uses: philfreshman/backyard/actions/pick-runner@v1
        with:
          token: ${{ secrets.RUNNER_STATUS_TOKEN }}

  test:
    needs: pick
    runs-on: ${{ needs.pick.outputs.runner }}
```

The action routes the real jobs to the Mac only when **both** are true:

1. The event is trusted: a push, or a pull request from a branch of the same repo. Fork pull requests and Dependabot always go to GitHub, so strangers can never run code on my Mac.
2. The repo's **gate** is online (see below).

Otherwise the jobs run on `ubuntu-latest`. Checking runner status needs a token with "Administration: read" (`RUNNER_STATUS_TOKEN` secret, as in fundo; see "GitHub access"). Without the secret, or once the token has expired, the jobs go to GitHub.

Repos point to a version tag (`@v1`), not `main`, so a change in Backyard cannot break every repo at once.

### Gate runners: the "Mac accepts work" signal

Each repo has one **gate**: a GitHub runner program on the Mac registered with only the label `backyard-gate` (no default labels). Normally no job targets that label, and a stub worker makes sure a gate can never run one (see below). Its only purpose is its status, which GitHub tracks:

- **Online** = the Mac accepts work for this repo.
- **Offline** = send it to GitHub.

All gates share one copy of GitHub's runner program (macOS arm64, the same version as the job image's runner), which the app downloads, checks against the SHA-256 in the release notes, and updates (see below). Each gate has its own folder for its registration (`.runner`, `.credentials`) and logs (`_diag`). The runner takes that folder from where its own program lives and resolves symlinks first, so a gate folder cannot simply link to the shared `bin/`. Instead the gate's `bin/` is a folder of **hard links** to the shared install's files: it costs about 44 KB of disk per gate instead of 86 MB, and needs no copy of `externals/` (Node for actions, 353 MB), because a gate never runs a step. The app registers each gate with `--no-default-labels --labels backyard-gate --disableupdate` and starts its `bin/Runner.Listener run` directly, without the `run.sh` wrapper. So the app does what `run.sh` would: when the listener exits with code 2 (a retryable error, for example a network problem at start) it starts it again after 5 s, and any other exit it did not ask for shows as a gate error in the event log and on the Repos screen.

**A gate cannot run a job.** No job asks for `backyard-gate`, but a workflow could: a job with `runs-on: backyard-gate` would run directly on macOS, outside any container. So in each gate folder, `bin/Runner.Worker` (the program that runs a job) is replaced by a three-line script that prints "A Backyard gate never runs jobs." and exits with an error. A job that reaches a gate then fails within a second without running a step, that message is its error, and the gate goes back to idle. (Leaving `Runner.Worker` out instead is worse: the gate hangs as "busy" for good.)

**Updating the runner.** Gates are registered with `--disableupdate`, and that is part of their security. A runner that updates itself does it inside its own folder: it replaces the gate's `bin/` with a full new copy, real `Runner.Worker` included, which would quietly remove the stub. So the app updates the gates itself. It unpacks the new version into `runner/<new version>/`, then for each gate builds `bin/` again from it (new hard links plus the stub) and restarts the gate. Only after that does it delete the old `runner/<version>/`; its disk space is freed only once no hard link points to the old files. GitHub expects a runner with automatic updates turned off to be updated within 30 days of each new release. If that is missed, the gate is expected to stop working (not tested; `run.sh` has its own exit code, 7, for a deprecated runner version) and every job silently goes to GitHub, so the app warns well before the deadline. The app follows the job image's runner version, which Renovate keeps current, but the app is built from source, so a Renovate bump reaches the Mac only when I rebuild the app.

The gates run as child processes of the Backyard app and stop when the app stops, also when it crashes. A plain child process outlives its parent on macOS, so each gate runs under a small **watchdog**: the app starts it with a pipe as its standard input and never writes to it. When the app ends, also through a crash or `kill -9`, macOS closes the pipe, and the watchdog stops the gate with SIGTERM (not SIGINT, which a program started in the background by a script ignores). A clean stop ends the runner's session, so GitHub shows the gate offline within about a second. The app stops a gate on purpose (at the capacity limit, when Docker stops, on quit) the same way: it closes the gate's pipe or sends the watchdog SIGTERM, which the watchdog passes on to the gate. The real watchdog is a small Node script or a tiny compiled helper, not the spike's bash script. On start, the app also stops any gate process left over from an earlier run: it reads the gate's PID file and signals that process only if it really is `<gate folder>/bin/Runner.Listener`, because after a reboot the PID may belong to another program. The app also takes the gates offline when Docker is not running. GitHub marks a runner offline by itself when it stops checking in: about 43 s after the gate's process is killed without a clean stop. So if the Mac crashes (and, still to be confirmed, sleeps or loses its network), the gates go offline and new jobs fall back to GitHub automatically; jobs whose pick job ran in those seconds wait for the Mac. A gate restarted after such an end needs about 2 more minutes to come back online, because GitHub still holds its old session.

### One fresh container per job

Jobs routed to the Mac target the label `backyard`. At first, no runner exists for them, so they wait in GitHub's own queue. The app then:

1. **Asks GitHub every few seconds** whether jobs labelled `backyard` are waiting in any of my repos. GitHub has no endpoint that lists waiting jobs across repos, so it asks per repo: the repo's workflow runs with status `queued` and with status `in_progress` (a run is `queued` while none of its jobs runs, also after its pick job has finished, and `in_progress` once one runs, while others may still wait for a free slot), then the jobs of each of those runs, which carry their `status` and `labels`. A job waits for Backyard when it is `queued` and its labels are only `backyard`. Every request is conditional (the last answer's ETag goes out as `If-None-Match`): when nothing changed, GitHub answers 304 "not modified", which does not count against the API limit (tested). The ETag depends on the request headers too, so every request sends the same ones.
2. **Checks that every waiting job of the repo is trusted** before it starts any runner for that repo. The pick job's rule is not enough here: a fork pull request runs the workflow file from the pull request, so it can write `runs-on: backyard` itself and never call `pick-runner`, and a one-time runner takes any matching job of its repo, not only the one it was started for. So the app looks at the run of every queued `backyard` job in the repo: its `event`, whether its `head_repository.full_name` is the repo itself, and whether its actor is Dependabot. While any of them is untrusted (the same rule as `pick-runner`), the app starts no runner for that repo and cancels that run; the history shows why.
3. When a slot is free, it asks GitHub for a **one-time (JIT) runner** registration for that repo (`POST /repos/{owner}/{repo}/actions/runners/generate-jitconfig` with the label `backyard`).
4. It starts a **fresh Docker container** from the job image, with that registration in the environment variable `ACTIONS_RUNNER_INPUT_JITCONFIG`. The runner reads it, removes it from its environment and masks it in its log, so the job cannot see it (tested). A fresh folder of the Mac is mounted at the runner's `_diag` folder, where the runner writes the job's log (see "Where the data comes from"). For a repo with Docker access, the app first creates the job's volumes and starts its Docker-in-Docker container, and starts the job container only once that Docker answers (see "Docker"); if it does not, the app deletes what it created and the registration, and the job waits for the next round.
5. The runner takes one job, runs it, and exits about half a second later; GitHub deletes the registration by itself. The app deletes the container and its `_diag` folder, and for a repo with Docker access the Docker-in-Docker container and the job's volumes. It deletes the volumes by name, because deleting a container with its volumes removes only volumes without a name.

A one-time runner takes any waiting job of its repo whose labels match, not necessarily the job that made the app start it. The app therefore counts waiting jobs and runners per repo instead of pairing them.

A runner whose job goes away before it connects (cancelled, drained on quit, or taken by another runner of the same repo) keeps waiting for a job that never comes, and its container never exits (how long the runner would wait was not tested). So in every round, when a repo has more started runners without a job than queued `backyard` jobs, the app stops the extra containers, with their Docker-in-Docker containers and volumes, and deletes their registrations, which GitHub keeps for a runner that never took a job. It gives each runner a short grace period first (the spike uses 60 s), because a job just handed to a runner leaves the `queued` list a moment before the runner shows it. Runners waiting for a job count against the capacity limit like running ones.

A crash or a hard shutdown can leave containers and volumes behind. On start, the app deletes every Docker-in-Docker container and per-job volume (found by a label the app sets) that has no job container of the same name, like the leftover `_diag` folders (see "Storage").

Waiting jobs start oldest first, across all repos.

All connections go from the Mac to GitHub. GitHub never connects to the Mac, so no ports are opened and the Mac needs no public address.

```mermaid
sequenceDiagram
    participant W as Workflow (GitHub)
    participant P as pick job (GitHub-hosted)
    participant A as Backyard app (Mac)
    participant C as Container (Mac)
    W->>P: start
    P->>P: trusted event? gate online?
    alt Mac accepts
        P-->>W: runs-on: backyard
        Note over W: job waits in GitHub's queue
        A->>W: (every few seconds) any waiting backyard jobs?
        A->>W: all of this repo's waiting backyard jobs trusted?
        A->>C: start fresh container with one-time runner
        C->>W: take job, run it, report result
        A->>C: delete container
    else Mac full, offline or untrusted event
        P-->>W: runs-on: ubuntu-latest
    end
```

### Docker

- The app talks to the Docker API (with the `dockerode` library), so it works with any Docker-compatible tool on the Mac: OrbStack (installed today), Docker Desktop or Colima. OrbStack is free for personal use only; Colima is free for any use (see "To verify", point 7).
- On macOS, all containers run inside one Linux VM that the Docker tool manages. Containers are separated from each other and from my Mac, but less strongly than separate VMs. This is fine because only trusted events reach the Mac.
- **Docker access** (a per-repo setting, off by default; see "Security"). A job that uses `services:`, `container:`, a Docker action or the `docker` command needs a Docker to talk to. A one-time runner takes any job of its repo, and the jobs list does not show which jobs use Docker, so **every job of a repo with Docker access gets its own rootless Docker-in-Docker container** (Docker's `docker:<version>-dind-rootless` image, changed so that its Docker runs as uid 1001, the job image's `runner` user), started just before the job container and deleted with it (see "One fresh container per job"). Jobs of that repo that do not use Docker pay its start too and run next to a privileged container. Tested in "To verify", point 5:
  - The job container joins the dind container's network (`--network container:<dind>`), the way a pod's containers share one. A service's published port is then on `localhost`, as on GitHub's runners, and two jobs can publish the same port.
  - The dind container puts its Docker socket, and nothing else, into a small volume that the job container mounts too; `DOCKER_HOST` points the job there. Rootless Docker's runtime folder (the control socket of rootlesskit, which runs Docker as an unprivileged user, and containerd's state) stays in a folder of the dind container that the job cannot see.
  - The runner hands Docker its own paths (`/home/runner/_work`, `/home/runner/externals`), which Docker looks up on its own side. So a fresh volume per job is the work folder at `/home/runner/_work` in both containers, and a volume with the runner's `externals` (the Node it runs JavaScript actions with), filled once per job image, is mounted read-only at `/home/runner/externals` in the dind container.
  - Docker runs as the runner's uid so that it can create the folders the runner asks it to mount in the shared work folder; with uid 1000, the image's own, every `container:` job fails at "Initialize containers". Files a `container:` job writes as its root then belong to `runner`.
  - The images a job pulls live in a volume of the dind container and go with it; nothing stays on the Mac. The app needs this second image, `ghcr.io/philfreshman/backyard-dind-rootless` from `images/dind-rootless/`, built and published like the job image (#52).
  - Not tried: mounting the repo's cache volume into the dind container too, so that `container:` jobs get the tool cache at `/__t`. It would change the Security rule that the cache volume is mounted in the job container only, because every container the job starts could then write into it.

### The job image

- Based on GitHub's official runner image (`ghcr.io/actions/actions-runner`; arm64 on the Mac, x64 in CI), with bun, Node and Playwright's Linux dependencies pre-installed, so jobs do not download them every time.
- Node and bun come from their official releases, checked against each release's SHA-256 list. Playwright's Linux dependencies are only Chromium's (what fundo uses); the browser itself is not in the image but downloaded into the cache volume. A job that needs Firefox or WebKit installs their libraries itself with `sudo`.
- The Dockerfile picks the Node and bun downloads by architecture, so the same file builds for arm64 (the Mac) and x64 (GitHub's Ubuntu runners, where the Docker integration tests run).
- The docker CLI (29.9.2) with buildx, and the `docker` group for `runner`, come from GitHub's runner image. That is all a job with Docker access needs from the image (see "Docker"); it has no `docker compose` (see "Known limitations").
- Built from `images/runner/` by Backyard's CI and published as a public image, `ghcr.io/philfreshman/backyard-runner`. The app pulls a pinned version; Renovate proposes updates.
- **Nothing a job needs should come from GitHub's download servers.** From the Mac they deliver 0.4–0.7 MB/s (other servers: 4–36 MB/s), so a fresh container that downloads bun, Node and the job's actions takes minutes before the first test (see "To verify", point 3). So:
  - `~/.bun/bin/bun` links to the image's bun: `oven-sh/setup-bun` uses an existing `~/.bun/bin/bun` of the asked version and downloads nothing.
  - The image keeps apt's package lists (58 MB), so the `apt-get update` in `playwright install --with-deps` takes about a second instead of 5–39 s on the Mac (4–11 s on GitHub's runners).
  - One **cache volume per repo**, mounted at `~/.cache` in that repo's containers, keeps what its jobs download: bun's package cache, Playwright's browsers and the runner's tool cache (`RUNNER_TOOL_CACHE`, where `actions/setup-node` and similar actions keep their downloads). The image points each of them there, so the app only mounts the volume. Per repo, because later jobs run what earlier ones left there (see "Security").
  - **Action archives** are shared by all repos, in one folder mounted read-only at `~/.cache/actions` in every container. The runner looks for each action in `ACTIONS_RUNNER_ACTION_ARCHIVE_CACHE` (`<owner>_<repo>/<commit SHA>.tar.gz`) before downloading it, and uses a file found there without any check, but never writes there. Only the app writes it: after a job it reads the actions and their SHAs from the job log ("Download action repository …"), downloads the ones it lacks once, and writes each to a temporary name and then renames it, so a job never sees half a file.
  - The spike measured all of this with one volume for everything (`spikes/jit-runner/`); the per-repo split and the read-only mount are not tested yet.

## Backyard app

### Structure

- **core** (package): the logic. It runs inside Electron, which uses Node, so core uses **Node APIs only** (no `Bun.*`). Bun stays the package manager and script runner.
- **desktop** (Electron app): a standard desktop app with a Dock icon and a main window (React). The core runs in Electron's main process, so closing the window keeps Backyard running. It can start at login (setting).
- **cli**: for example `backyard add-repo owner/name`, `backyard status`, `backyard pause`. It talks to the running app over a local socket and replaces fundo's `setup-ci-runner.sh`. It is a thin client, so it can be compiled into a single file with `bun build --compile`.

The window talks to the core through Electron's built-in messaging (IPC), the CLI through the socket. Both use the same messages, defined once as Zod schemas in core.

"App running" means "Backyard available". If the app is not running, all gates are offline and everything runs on GitHub.

### Zones inside core

Three zones, like diffpack's `routes → components → lib`, enforced with fallow boundaries:

| Zone | Contains | May import |
|---|---|---|
| rules | Pure logic: capacity, queue order, when gates go on and off | nothing outside rules |
| adapters | GitHub (Octokit), Docker (dockerode), runner processes, storage | rules |
| app | Electron main process, CLI socket server | rules, adapters |

fallow also keeps rules pure: code in rules may not call the file system, child processes, the network, `process`, timers, the clock or randomness; time and other outside values come in as arguments. It sees calls only, not a property read such as `process.env`.

`apps/desktop` and `apps/cli` import only core's public entry (`packages/core/src/index.ts`), never a file inside a zone. Every source file belongs to a zone, so a new folder cannot slip past the rules.

Adapters are passed in, never reached globally (like diffpack's injected `Fetcher`), so tests use fakes. The GitHub adapter sits behind one interface, so a GitHub App can replace the personal token later.

### Window stack

- React 19, TanStack Router (hash history, because Electron loads local files), TanStack Query fed by IPC events, TanStack Virtual for long logs, Base UI components.
- Plain CSS with CSS variables for the terminal colours, one file per area (like nightbar and diffpack).
- JetBrains Mono from `@fontsource`.

### Build and install

- electron-vite builds the main process, preload and window; electron-builder makes `Backyard.app` and rebuilds native modules (`better-sqlite3`) for Electron.
- `bun run app:install` builds the app and copies it to /Applications.
- No Apple signing or notarization (built and used on my own Mac only), no auto-update, no published app releases. The app shows the commit it was built from.

### Capacity settings

| Setting | Example | Meaning |
|---|---|---|
| Max parallel jobs | 3 | At most this many job containers run at once |
| When full | Offline / Queue | What happens when all slots are busy |
| Max total jobs (Queue mode only) | 6 | Running + waiting. Here: 3 running, 3 waiting |

Rule: the Mac accepts new work while `running + waiting < limit`. The limit is "max parallel jobs" in Offline mode and "max total jobs" in Queue mode. When the limit is reached, the app takes all gates offline. When a job finishes, the gates come back online.

### Quitting, sleep and draining

- **Drain on quit.** Before quitting, the app cancels jobs that are still waiting for the Mac and re-runs their workflow runs. The re-run's pick job sees the Mac offline and uses GitHub.
- **Keep awake.** While the app has accepted jobs, it keeps the Mac from sleeping (Electron's `powerSaveBlocker`).
- A hard crash cannot drain. Waiting jobs continue when the Mac is back, or I re-run them by hand. GitHub cancels a job that waits more than 24 hours.

### Look

Terminal style: dark background, JetBrains Mono everywhere, prompt-style headings (`$ backyard status`), text glyphs for states (`▶ running`, `◷ waiting`, `✓ passed`, `✕ failed`). Mockups: [Backyard app mockups](https://claude.ai/artifact/UByJPUBme4QdUCdj7PCkin) (private to me).

### Main window

Sidebar with four screens:

- **Jobs:** running and waiting jobs (repo, workflow, branch or PR, current step, duration), capacity at a glance, recent results, and an event log (gates online/offline, containers started). A job opens its **job detail**: steps with durations and the live log (follow, search, wrap, copy), plus "open on GitHub" and "cancel".
- **History:** past jobs with result, where they ran (Mac, or GitHub and why: Mac full, fork PR, drained on quit), duration, and links to logs or the GitHub run. Filters by repo, result and place.
- **Repos:** add a repo (registers its gate and sets `RUNNER_STATUS_TOKEN`), gate status, token status, Docker access per repo, pause or resume a repo. Turning Docker access on shows this warning and asks to confirm:

  > **Docker access** lets this repo's jobs start their own containers: `services:`, `container:`, Docker actions and `docker` commands. Each job gets its own Docker, deleted after the job. It cannot see or change the Mac's containers, images or volumes (other projects' or other repos'), and the containers it starts cannot reach the Mac's files. But a job can run any image and any code in it, with this repo's secrets, and its Docker runs in a privileged container that a Linux kernel bug could break out of, into the Docker VM and from there to my files. Turn it on only for repos whose workflows and dependencies I trust.
- **Settings:** capacity (max parallel jobs, Offline/Queue, max total jobs), app (start at login, menu bar icon, keep awake, drain on quit), GitHub (token, how often to check), Docker (engine, job image, Docker-in-Docker image, cache volume).

### Menu bar icon (optional)

Off by default; turned on in Settings. It is a small summary, not the main UI: an icon that shows the state (idle, number of running jobs, paused, offline or error), and a menu with running and waiting jobs plus "open backyard", "pause" and "quit (drains queue)". Settings choose what the icon shows (icon only, running count, or running/waiting).

### Where the data comes from

- **The job's log** from the runner's own log files. Each job container gets a fresh folder of the Mac mounted at the runner's `_diag` folder, and nothing extra runs in the container. The runner writes each step's output to `_diag/pages/` and every line again to one page for the whole job, then deletes each page about half a second after its step or the job ends, once it is uploaded to GitHub. So the app opens each page as soon as it appears (an open file can still be read after it is deleted): the step pages feed the live log in the job detail, each closed once the next step's page appears, and the job's page stays open until the job ends and is copied into the job's log file as it grows. The runner writes these files in 4 KB pieces and the rest when the step ends, so a step that prints a line now and then shows its lines only when its step ends (see "Known limitations"). Everything in the folder is written by the job and handled as untrusted (see "Security").
- **The current step and the job's result** from the container's output (`docker logs`, through the Docker API): the job image prints the runner's own trace there, which names each step as it starts ("Processing step: DisplayName='…'"), each step's result and the job's result, and holds the job message with each step's id (the id in its page's file name) and name. It holds none of the steps' output.
- **The GitHub API** for which job a runner took (the job's `runner_name` is the container's runner name, in the jobs list the app already polls), its run, workflow, branch and numeric job id, run links and final results, and the job's log after the job if the copy failed.

### Storage

Everything lives in the app's data folder (`~/Library/Application Support/backyard/`). There is no database server.

| Data | Where | Why |
|---|---|---|
| Settings (capacity, menu bar, polling…) | JSON file | Small, rarely changes |
| Repo list | JSON file | Small |
| GitHub tokens: the app's and `RUNNER_STATUS_TOKEN` | macOS keychain, through Electron's `safeStorage` | Secret. The app needs `RUNNER_STATUS_TOKEN`'s value to set it in each repo it adds |
| Runner program for the gates, and one folder per gate | `runner/<version>/` and `gates/<owner>/<repo>/` | A gate folder holds the gate's registration, including its private key, so it stays on the Mac and out of any repo. The app deletes it when it removes the gate |
| Running and waiting jobs, gate status | Memory only | Live state. GitHub is the source of truth, so after a restart the app asks again |
| Job history | SQLite (one file) | Grows every day; the History screen filters and pages through it |
| Job logs | Plain text files, one per job, copied from the runner's page for the whole job while it runs | Can be large. History stores only the file path. Logs older than N days are deleted (setting). The copy is capped (setting), because the job writes it |
| The runner's `_diag` folder of a running job | `job-folders/<container name>/`, mounted into that job's container only | Where the runner writes the job's log. Written by the job, so read as untrusted; deleted together with the container. On start, the app deletes every folder there that has no running container of that name, left behind by a crash or a hard shutdown (like leftover gates) |

Backyard keeps its own history because GitHub does not know the Backyard-specific parts: whether a job ran on the Mac or on GitHub, why it went to GitHub (Mac full, fork PR, drained on quit), and how long it waited in the queue.

SQLite is reached through `better-sqlite3`, or Node's built-in `node:sqlite` if it is stable in the Electron version we use. Drizzle (typed queries in TypeScript) is optional; history is only one or two tables.

## GitHub access

- **The app** uses one fine-grained personal access token, stored in the keychain. A fine-grained token reaches only the repos chosen when it is made, with only the permissions chosen there. It needs Actions, Administration and Secrets (each read and write) and Metadata (read-only) on every repo Backyard serves.
- **`RUNNER_STATUS_TOKEN`** in each repo is a separate token with only "Administration: read" (and Metadata). It can read but change nothing: no settings, no runners, no code. It is one token for all repos Backyard serves, so a copy leaked from any one repo, public or private, reads the runner lists, the other read-only administration data (such as settings) and the metadata of every one of them, the private ones included.

### Calls the app makes

Every call and the permission it needs, from [GitHub's list of permissions per endpoint](https://docs.github.com/en/rest/authentication/permissions-required-for-fine-grained-personal-access-tokens) (read 2026-12-06). All of them work with fine-grained tokens. The app's GitHub adapter makes no other call.

| What for | Endpoint | Permission |
|:--|:--|:--|
| Polling: waiting runs | `GET /repos/{owner}/{repo}/actions/runs?status=queued` and `?status=in_progress` | Actions: read |
| Polling: their jobs (status, labels, the runner that took a job) | `GET /repos/{owner}/{repo}/actions/runs/{run_id}/jobs` | Actions: read |
| Trust check (event, head repository, actor), run links | `GET /repos/{owner}/{repo}/actions/runs/{run_id}` (also in the runs list) | Actions: read |
| A job's details and result | `GET /repos/{owner}/{repo}/actions/jobs/{job_id}` | Actions: read |
| A job's log after it ended, if the copy failed | `GET /repos/{owner}/{repo}/actions/jobs/{job_id}/logs` | Actions: read |
| Cancel an untrusted run; cancel waiting runs on quit | `POST /repos/{owner}/{repo}/actions/runs/{run_id}/cancel` | Actions: write |
| Re-run the drained runs on quit | `POST /repos/{owner}/{repo}/actions/runs/{run_id}/rerun` | Actions: write |
| Gate status, one-time runners that never got a job | `GET /repos/{owner}/{repo}/actions/runners` | Administration: read |
| One-time runner per job | `POST /repos/{owner}/{repo}/actions/runners/generate-jitconfig` | Administration: write |
| Register a gate (`config.sh --token`) | `POST /repos/{owner}/{repo}/actions/runners/registration-token` | Administration: write |
| Remove a gate (`config.sh remove --token`) | `POST /repos/{owner}/{repo}/actions/runners/remove-token` | Administration: write |
| Delete a registration (a one-time runner without a job, a gate whose folder is gone) | `DELETE /repos/{owner}/{repo}/actions/runners/{runner_id}` | Administration: write |
| "Require approval for all outside collaborators" (optional, public repos only; a private repo answers 422) | `PUT /repos/{owner}/{repo}/actions/permissions/fork-pr-contributor-approval` | Administration: write |
| Set `RUNNER_STATUS_TOKEN`: the repo's key to encrypt it with | `GET /repos/{owner}/{repo}/actions/secrets/public-key` | Secrets: read |
| Token status on the Repos screen: is the secret set | `GET /repos/{owner}/{repo}/actions/secrets/RUNNER_STATUS_TOKEN` | Secrets: read |
| Set `RUNNER_STATUS_TOKEN` | `PUT /repos/{owner}/{repo}/actions/secrets/RUNNER_STATUS_TOKEN` | Secrets: write |
| Add a repo: does it exist, is it public | `GET /repos/{owner}/{repo}` | Metadata: read |
| API budget | `GET /rate_limit` (and the `x-ratelimit-*` headers of every answer) | none |
| Action archives for the cache (see "The job image") | `GET /repos/{owner}/{repo}/tarball/{ref}` of the action's repo | none for public actions: a fine-grained token can read every public repo ([GitHub docs](https://docs.github.com/en/authentication/keeping-your-account-and-data-secure/managing-your-personal-access-tokens), read 2026-12-06) |

`pick-runner`, with `RUNNER_STATUS_TOKEN`, makes one call: `GET /repos/{owner}/{repo}/actions/runners` (Administration: read).

### Token setup

Both tokens are made by hand in GitHub: fine-grained tokens cannot be created through the API. On github.com: profile picture > Settings > Developer settings > Personal access tokens > Fine-grained tokens > Generate new token ([GitHub docs](https://docs.github.com/en/authentication/keeping-your-account-and-data-secure/managing-your-personal-access-tokens)).

**Backyard app token**

- Token name: `backyard`. Resource owner: my account. Expiration: a date (at most 366 days); the app warns before it ends.
- Repository access: "Only select repositories", every repo Backyard serves. A repo added to Backyard later must be added to the token too (edit the token; it keeps its value).
- Repository permissions:

  | Permission | Access | Why |
  |:--|:--|:--|
  | Actions | Read and write | Read: find the jobs waiting for the Mac (each repo's queued and in-progress runs and their jobs), check that their runs are trusted, and read a job's result and, if the copy failed, its log. Write: cancel an untrusted run; on quit, cancel the runs still waiting for the Mac and re-run them |
  | Administration | Read and write | Read: list the repo's runners (gate status, one-time runners that never got a job). Write: create one-time runners, get the tokens that register and remove a gate, delete runner registrations, and turn on "Require approval for all outside collaborators" for a public repo |
  | Secrets | Read and write | Read: the repo's public key, which encrypts a secret before it is sent, and whether `RUNNER_STATUS_TOKEN` is set. Write: set `RUNNER_STATUS_TOKEN` |
  | Metadata | Read-only | Every fine-grained token has it; GitHub selects it by itself. Read the repo itself (whether it exists, whether it is public) |

- Account permissions: none.
- Pre-filled form (the repositories are still chosen by hand; [URL parameters](https://docs.github.com/en/authentication/keeping-your-account-and-data-secure/managing-your-personal-access-tokens)): `https://github.com/settings/personal-access-tokens/new?name=backyard&description=Backyard+app&expires_in=366&actions=write&administration=write&secrets=write&metadata=read`

**`RUNNER_STATUS_TOKEN`**

- Token name: `backyard-runner-status`. Resource owner: my account. Expiration: a date (at most 366 days); the app warns before it ends, because an expired one sends every job to GitHub without an error.
- Repository access: "Only select repositories", the same repos as the app token.
- Repository permissions:

  | Permission | Access | Why |
  |:--|:--|:--|
  | Administration | Read-only | `pick-runner` lists the repo's runners to see whether its gate is online |
  | Metadata | Read-only | Every fine-grained token has it; GitHub selects it by itself |

- Account permissions: none.
- Pre-filled form: `https://github.com/settings/personal-access-tokens/new?name=backyard-runner-status&description=Backyard+pick-runner&expires_in=366&administration=read&metadata=read`
- I give it to the app once. The app keeps it encrypted like its own token and writes it into the `RUNNER_STATUS_TOKEN` secret of each repo it adds, and of every repo again when I give it a new one. One token serves all repos: a secret leaked from one repo can read the runner lists and other read-only administration data of the others, but change nothing and read no code.

## Versions and releases

- semantic-release (like diffpack) tags releases `v1.2.3` from Conventional Commits, and moves a `v1` tag along, for the `pick-runner` action that other repos use. A breaking change to the action becomes `v2`.
- The job image and the Docker-in-Docker image are published by CI with version tags; the app pins one version of each.
- The app has no releases: it is built from source on my Mac.
- Branches follow my usual flow: work branches into `development`, release pull requests from `development` into `main`.

## Testing

- **Core:** Vitest through `vp test`, with fakes for GitHub and Docker. The rules zone is pure logic, so most tests need no fakes at all.
- **Docker integration:** tests against real Docker run in CI on GitHub's Ubuntu runners (they have Docker).
- **Window:** Playwright opens the React window in a normal browser, with a fake core behind the messages. It does not cover Electron itself.
- **`pick-runner` action:** a test workflow in Backyard's CI, then fundo as the canary: a new version is tried there before the `v1` tag moves.

## Repo tooling

Same setup as my other repos:

- bun workspaces, Vite+ (`vp` for test, lint, format, check), TypeScript 7.
- fallow (dead code, duplication, boundaries) and jscpd (copied code), both in a husky pre-commit hook and in CI. The hook's `fallow audit` compares with the commit where the branch left `development`, like a pull request.
- actionlint (checks workflow files, with shellcheck over their `run:` scripts), zizmor (security checks for workflows and actions) and shellcheck over every `.sh` file, since Backyard ships an action.
- actionlint does not look inside `action.yml`, so composite actions (notably `actions/pick-runner`) keep their shell logic in `.sh` files, where shellcheck covers it, and their `run:` steps stay one-line calls.
- Branch-name check, and one "All checks passed" job as the required check on `development`.
- CI (`.github/workflows/ci.yml`) runs on pull requests into `development` and `main` and on pushes to them, always on `ubuntu-latest`. It repeats the hook's checks, runs `fallow audit` as the pull request gate and the full fallow run on pushes, checks commit messages, branch names (`<type>/<kebab-case>`; `main` only takes `development`), and runs actionlint, shellcheck and zizmor. "All checks passed" fails unless every job succeeded or was skipped only because it belongs to the other event.
- Self-hosted Renovate (`renovate.json`, run by `.github/workflows/renovate.yml` on `ubuntu-latest` with the `RENOVATE_TOKEN` secret): one grouped weekly PR into `development` on Saturdays (shared with nightbar), on an `update/` branch with Conventional Commit messages so it passes CI's checks. 14-day minimum release age, the same as `bunfig.toml`; security fixes skip the weekday and the delay. Renovate merges the PR itself on a later daily run, only when every check is green. It covers the bun workspace (the root `catalog` only from Renovate 45.14 on, the first version that reads bun catalogs), actions (pinned by SHA), and tool versions pinned in workflows or the job image's Dockerfile with a `# renovate:` comment. actionlint's download is checked against a SHA-256, and Renovate updates that hash together with the version, from the release's checksums file.
- The bun version is set once, in `packageManager` in the root `package.json`; CI's setup-bun reads it. `renovate.json` repeats it as `constraints.bun`, so Renovate rebuilds `bun.lock` with the same bun, and Renovate updates both in the same PR.
- The job image's base image needs its version from GitHub releases. Renovate holds back an update that has no release date, and it gets release dates for Docker Hub images but not for GHCR, so a plain `FROM ghcr.io/actions/actions-runner:<tag>` would never be updated. So the Dockerfile puts `# renovate: datasource=github-releases depName=actions/runner extractVersion=^v(?<version>.+)$` right above `ARG RUNNER_VERSION=…` (the image tags have no `v`, the release tags do), then `FROM ghcr.io/actions/actions-runner:${RUNNER_VERSION}`. GitHub releases have dates, so the 14-day delay works. Renovate's Dockerfile manager still reads that `FROM` through the `ARG` and lists it as waiting forever, so `renovate.json` turns it off for that image with a package rule, like the one for `ghcr.io/renovatebot/renovate`.
- `AGENTS.md` holds the commands, the gates and the rules for every agent; `CLAUDE.md` imports it and adds only the notes for Claude; `CONTRIBUTING.md` is the short start for people.

## Security

- Untrusted events (fork pull requests, Dependabot) never run on the Mac. `pick-runner` sends them to GitHub, and because a fork pull request can name `backyard` itself, the app also checks the run of every queued `backyard` job of a repo before it starts a runner there, and cancels an untrusted one (see "One fresh container per job"). Optionally, the app sets "Require approval for all outside collaborators" when it adds a public repo.
  - Tests, in core's `rules`: one case per event type for the trust check: `push`, `pull_request` from the same repo and from a fork, `pull_request_target`, `workflow_dispatch`, `schedule`, `merge_group`, `workflow_run` started by a fork's pull request, and Dependabot's push and pull request. A repo with one trusted and one untrusted queued job starts no runner. Once the app exists, one check end to end in `backyard-test`: a pull request from a fork with `runs-on: backyard` is cancelled and no container starts.
- A gate cannot run a job: its `Runner.Worker` is a stub that fails any job that names `backyard-gate`, so nothing ever runs on macOS outside a container. Gates are registered with `--disableupdate` and must stay so, because a self-update would bring back the real `Runner.Worker`; the app updates them itself (see "Gate runners").
- Every job runs in its own fresh container, deleted afterwards. It cannot see my home folder, SSH keys or keychain, because nothing from the Mac is mounted except the cache volumes and the job's own, empty `_diag` folder.
- **The job's `_diag` folder is the job's to write.** The runner and the job's steps run as the same user, so a step can write any file there, and did in the spike (a file, and a symlink to `/etc/hosts`, which on the Mac points to the Mac's `/etc/hosts`). The app reads that folder as untrusted input:
  - It reads only files in `pages/` named like the runner's pages (`<id>_<id>_<n>.log`), and never writes into the folder or uses a path read from it.
  - `pages` must be a real folder: the app checks it with `lstat` before each listing and before opening any page, and refuses the folder for the rest of the job once it is a symlink or not a folder. `O_NOFOLLOW` covers only the last part of a path, and the job could otherwise point `pages` at any folder of the Mac (a relative link works without knowing my user name). A short race remains: the job can swap `pages` for a link and back between the check and the open, because Node has no `openat`; checking `pages` again after the open narrows it.
  - It opens each page with `O_NOFOLLOW | O_NONBLOCK` and then checks with `fstat` that the open file is a regular file. Without `O_NONBLOCK`, opening a FIFO blocks before any check can run (tested), and in Node each blocked open holds one of libuv's four thread-pool threads, so a few FIFOs would stall all file access of the app.
  - It opens at most a few hundred pages per job (the spike uses 500), ignores the rest and notes that in the job's history. It closes a step's page once the next step's page appears; only the job's page stays open. Every open page uses a file descriptor of the app's main process, which also runs the other jobs, the gates and SQLite, so tens of thousands of fake pages would otherwise break the whole app.
  - It splits lines longer than 64 KB into 64 KB pieces, in the copy and in the window. A real log line is far shorter, and a single line of many megabytes would otherwise sit whole in memory and in one row of the window; splitting instead of cutting keeps every byte up to the copy's cap.
  - It shows the text as text: it holds ANSI colour codes, which the window turns into colours, never into HTML.
  - It stops copying a job's log at a size limit. That protects the copy, not the disk: the job writes straight into its folder on the Mac's disk. So the app also checks the folder's size every few seconds and stops the container above a limit (setting). This is not a new kind of risk: everything a container writes already ends up on the Mac's disk, in OrbStack's disk image.
  - It deletes the folder with the container, and on start every leftover folder (see "Storage").

  Each job gets its own folder, so a job cannot reach another job's log or the app's data. The runner's trace in `docker logs` is no more trusted: a step can write to the runner's output too, as the same user.
- **The cache volumes are not clean state.** What a job writes into its repo's volume stays there, and later jobs of that repo run it without any check: bun's cached packages, Playwright's browser, and tools in the tool cache, such as the `node` that `setup-node` puts on the `PATH`. So one compromised dependency in a trusted push, for example a `postinstall` script, can plant code that every later job of that repo runs, with that repo's `GITHUB_TOKEN` and secrets, until the volume is wiped. One volume per repo keeps this inside the repo. The action archives, which jobs of every repo run, are mounted read-only and written only by the app. I accept the rest of this risk for the speed (see "Job caches" in Decisions); the app can wipe a repo's volume.
- **Docker access is off by default**, a per-repo setting, only for my own repos. How a job gets Docker decides what it can do (tested with `spikes/docker-access/reach.sh`, see "To verify", point 5):
  - **The Mac's Docker socket** (not used). The job then controls all of Docker on the Mac. It sees, stops, deletes and reads every container, image and volume, other projects' included (their databases, their settings and secrets), every other repo's cache volume, and the other running job containers: `docker inspect` shows a container's environment, including its one-time runner registration, and `docker exec` runs code in it with that job's secrets. It can start a container with any Mac folder mounted (the whole home folder, SSH keys, the app's data folder with the gates' private keys) or a privileged container, which can mount the Docker VM's disks or, through OrbStack's file sharing, the Mac's whole file system by itself. In effect, the job runs as my Mac user.
  - **Its own Docker-in-Docker** (rootful, not used). The job sees only its own Docker, but that Docker is root in a privileged container, so a privileged container the job starts there can still mount the Docker VM's disks (with every volume of the Mac's Docker) and the Mac's file system, and wrote a file into a Mac folder in the test.
  - **Its own rootless Docker-in-Docker** (the design, see "Docker"). The job sees only its own containers, images and volumes, and the Mac's folders do not exist for it. Its Docker runs as an unprivileged user in a user namespace, so a privileged container there is privileged only inside it: reading the Docker VM's disk, raw or by mounting it, and mounting the Mac's file system were refused. What stays: the job runs any image and any code with its secrets and reaches the network like every job, and the dind container itself must run `--privileged` (rootless Docker needs it), so a kernel bug in user namespaces would be a way out. This is weaker than a VM per job.
  - The rules above stay as they are with the design: the repo's cache volume, the action archives and the job's `_diag` folder are mounted in the job container only, the dind container gets no Mac folder and only one other volume of the Mac's Docker: the runner's `externals`, shared by the jobs of all repos and mounted read-only. Rootless Docker cannot make a read-only mount writable again (a privileged container in it could not write to it, remount it or bind-mount it writable, tested), so a job cannot change what other repos' jobs run. The trust check of queued runs matters even more. With the Mac's socket every one of them would break: a job could write into another repo's cache volume, into the action archives (by mounting their Mac folder writable) and into other jobs' `_diag` folders, and read the app's data.
- **The app's token can do much more than Backyard needs.** Runners need "Administration: write", and GitHub has no narrower permission for them: the same permission can change a repo's settings, add collaborators and delete the repo. Actions and Secrets write can cancel any run and overwrite any Actions secret. So the token reaches only the repos Backyard serves, has an end date, lives encrypted in the keychain, never goes into a file, a log or a container (a one-time runner gets only its own registration), and the GitHub adapter makes only the calls in "GitHub access". `RUNNER_STATUS_TOKEN` is the one that sits in the repos, and it can only read.
- Backyard's repo holds no secrets. The app keeps its GitHub token and `RUNNER_STATUS_TOKEN` encrypted with Electron's `safeStorage` (backed by the macOS keychain).

## Known limitations

- **Personal GitHub account.** Runners can only be registered per repo (account-wide runners need an organization). The app handles this: one gate per repo, one-time runners per job. `RUNNER_STATUS_TOKEN` must be set in every repo (the app can do it).
- **Adding a repo starts in GitHub's settings.** Both tokens list their repos, and a fine-grained token cannot be made or changed through the API, so before the app can add a repo I add it to both tokens by hand. When a call for a repo answers 403 or 404, the app says which token lacks the repo. Both tokens also expire. The app reads each token's end date from GitHub's answers (the `github-authentication-token-expiration` header; for the status token from one call of its own, such as listing a repo's runners; not checked yet) and warns before it.
- **arm64 vs x64.** The containers are arm64 Linux, `ubuntu-latest` is x64. Most JS tooling does not care. Option: fall back to `ubuntu-24.04-arm` so both paths use the same CPU type.
- **Shared Docker VM.** Job containers are less separated from each other than separate VMs. Acceptable because only trusted events run on the Mac.
- **Electron size.** The app uses roughly 150–300 MB of RAM. Irrelevant on this Mac.
- **Small overshoot.** Two workflows can check the gate in the same second, and one workflow run can contain several jobs. So the queue can briefly hold one or two jobs more than the limit. They just wait a bit longer.
- **Start delay.** A job waits about 14 s (11–21 s) on the Mac before it starts, against 2–5 s on GitHub-hosted runners. Noticing it takes a few seconds (polling); the one-time runner itself needs about 7 s (registration 1.3 s, connecting 3 s, receiving the job 3 s).
- **Slow downloads from GitHub.** GitHub's download servers deliver 0.4–1.7 MB/s to the Mac (measured on a Saturday evening; other servers 2–36 MB/s, and GitHub's own runners get about 150 MB/s from the same servers). Everything a job downloads from there is slow: a new bun or Node version, a new action version, the job's own `git` checkout (2–7 s for fundo). The cache volume keeps each download for the next job, but the first job after a change pays for it, and a job that asks for a bun version other than the image's downloads it every time (`setup-bun` keeps it in `~/.bun` and in GitHub's Actions cache, not in the volume): about a minute in each of diffpack's jobs.
- **Empty cache volume.** The first fundo run into a new cache volume took 8 and 17 minutes, mostly downloads from GitHub. With one volume per repo, every repo pays this once, and again after its volume is wiped. Pre-filling the volume, for example by running a repo's jobs once when it is added, would hide it.
- **Jobs of one repo share its cache volume.** Two of fundo's jobs that needed the same missing Node version both installed it into the tool cache at once without breaking, but that was luck: `@actions/tool-cache` first deletes the version's folder and its `.complete` marker, then copies, so a second install can delete the folder that a running job's `PATH` points to. The app avoids it by pre-filling the tool cache when it adds a repo, like the action archives.
- **Docker access pulls images in every job.** Each job's Docker starts empty, so a `postgres` service is downloaded again in every job: 7–8 s for `postgres:17-bookworm` with three jobs pulling at once, which made "Initialize containers" 10–18 s, about what GitHub's runner takes (10–14 s), against 2–5 s with the image already in the Mac's Docker. Docker Hub also limits pulls without a login per IP address. A pull-through cache the app runs for all jobs (a registry mirror, `--registry-mirror` in each dind) would fix both; not tested.
- **No `docker compose` in the job image.** It has the docker CLI and buildx from GitHub's runner image, but not the compose plugin that `ubuntu-latest` has. None of my repos' workflows use Docker today; add it to the image when one does.
- **OrbStack is free for personal use only.** Running jobs of a repo I am paid for (client work, freelance, my employer's) on the Mac needs an OrbStack license (8 USD per user per month) or a switch to Colima (see "To verify", point 7).
- **Docker access is tested with OrbStack only.** Docker Desktop and Colima run privileged containers and rootless Docker-in-Docker too, but were not tried.
- **Gate offline delay.** When a gate ends without a clean stop (the Mac crashes, or the gate's own process is killed), GitHub shows it online for about 43 s more. Pick jobs in that window send work to the Mac, and it waits there until the Mac is back. A gate started again in that state needs about 2 more minutes to come online, because GitHub still holds its old session. A crash of the app itself does not cause this: the watchdog stops the gates cleanly within a second or two. Mac sleep and network loss are still to be measured (see "To verify").
- **The live log comes in pieces.** The runner writes a step's output to its log file 4 KB at a time and the rest when the step ends, and nothing can change that from outside. A step that prints a lot (tests, installs) shows up within about 0.3 s; a step that prints a line now and then, such as a slow build, shows its lines only when 4 KB have gathered or the step ends. GitHub's own page shows every line as it comes, because the runner sends lines to GitHub directly, which the app cannot read. The complete log is not affected. The current step's name and its result are live (from the runner's trace).
- **Gate memory.** Each idle gate uses about 77 MB (what Activity Monitor shows), so ten repos cost about 0.8 GB. Its CPU use is close to zero.
- **Gate updates by the app.** Gates are registered with automatic updates turned off, because a self-update would replace the gate's `bin/` and bring back the real `Runner.Worker`. The app has to update them within 30 days of each runner release, or the gates are expected to stop working and every job silently goes to GitHub. A Renovate bump of the runner version reaches the Mac only when I rebuild the app, so the app warns before the deadline.

## Decisions

| Topic | Decision | Why | Alternatives considered |
|---|---|---|---|
| Scope | Runner only; the workflow library is a separate project (factory) | Focus on one idea first | Workflow library and runner in one repo |
| Pick-runner | Composite action in Backyard, `@v1` | One shared file, each repo keeps control of its own jobs | Reusable workflow in Backyard; copying the logic into every repo |
| Repo visibility | Public | Public repos cannot use actions from a private repo | Private with "Accessible from repositories owned by the user" (private repos only) |
| Where jobs run | Fresh Linux container per job | Clean state every job except the cache volumes (see Security), matches the Ubuntu fallback, isolated from my files, no port clashes between parallel jobs | Native macOS with a separate user; one long-running Ubuntu VM; one VM per repo |
| Container technology | Docker API (OrbStack, Docker Desktop or Colima) | Familiar, mature, official runner image, path to `services:` support | Apple `container` (stronger separation, but young and Swift-centric); Tart (Tartelet is unmaintained) |
| Docker tool | OrbStack, while Backyard runs only repos I work on in my free time | Free for personal use, already installed, and every measurement ran on it | Colima (free for any use, MIT; the switch when Backyard runs paid work and I do not buy an OrbStack license); Docker Desktop (free for personal use and companies under 250 employees and 10 million USD revenue) |
| App technology | Standard Electron desktop app + TypeScript + React, menu bar icon optional | My own stack, so I can read and maintain it | Swift + SwiftUI (I don't know Swift); Tauri (Rust backend) |
| Where core runs | Electron main process; window via IPC, CLI via local socket, shared Zod messages | One thing to install; "app running" = "Backyard available" | Separate background service (launchd); no CLI |
| Core structure | Zones (rules, adapters, app) enforced by fallow; adapters passed in | Testable rules, no tangles, same approach as diffpack | Feature folders without import rules |
| Styling | Plain CSS with CSS variables | Small custom look, same as nightbar and diffpack | Tailwind 4 |
| Font | JetBrains Mono | Readable in logs, as in the mockups | Geist Mono |
| Build | electron-vite + electron-builder | Well-known Electron setup, fewer surprises | Vite+ with electron-builder; Electron Forge |
| GitHub sign-in | Fine-grained personal token; GitHub App later | Quick to set up; adapter allows the switch | GitHub App from the start |
| Token permissions | App token: Actions, Administration and Secrets read and write, Metadata read-only. `RUNNER_STATUS_TOKEN`: Administration and Metadata read-only. Both on "Only select repositories", the repos Backyard serves | The least that covers every call (see "GitHub access"); every endpoint works with fine-grained tokens | "All repositories" (no step per new repo, but reaches every repo); a classic token (`repo` scope: everything in every repo) |
| `RUNNER_STATUS_TOKEN` | One token for all repos, made by me, set as each repo's secret by the app | Fine-grained tokens cannot be made through the API, so every token is a manual step and a renewal. The price: it can only read, but a copy leaked from any one repo reads the administration data and metadata of every repo Backyard serves, private ones included | One token per repo (a leaked secret reads only its own repo, but one more token to make and renew per repo) |
| Job image | Built in CI, published to GHCR, pinned by the app | Repeatable and versioned | Built on the Mac |
| Job image contents | Node (current LTS line) and bun from their official releases; only Chromium's libraries for Playwright | A leaner image, and Chromium is what fundo tests with | NodeSource's apt repository; the libraries for all three Playwright browsers |
| Releases | Tags for the action only; app built from source | Other repos depend only on the action | Also release the app |
| Window tests | Playwright in a browser against a fake core | Fast, stable, runs on GitHub's Ubuntu runners | Real Electron app; both |
| Accept signal | Per-repo gate runner | Needs nothing outside GitHub; GitHub takes it offline if the Mac disappears | Reservation endpoint through a tunnel (see Future) |
| Gate install | One shared runner install; each gate folder's `bin/` holds hard links to it | About 44 KB of disk per gate; symlinks do not work, because the runner resolves them and would keep every gate's registration in the shared install | A full copy per gate (440 MB each); APFS clone copies (`cp -c`, also free on disk but less obvious) |
| Gate safety | A stub `Runner.Worker` in each gate folder | A job that names `backyard-gate` fails within a second and runs nothing (tested) | Trusting that no workflow names the label; leaving `Runner.Worker` out (the gate then hangs as busy) |
| Gate lifetime | A watchdog per gate that stops it when the app's pipe closes; leftover gates stopped on start | Also works when the app crashes or is killed: the gate is offline about 1.5 s later (tested) | Plain child process (outlives the app and stays online); a process group (a crash kills only the app, not its group); a launchd service (runs without the app) |
| Noticing waiting jobs | Ask GitHub every few seconds, per repo, with conditional requests: runs that are `queued` or `in_progress`, then their jobs; slower when the API budget runs low | Simple, no public address needed; an unchanged answer (304) costs nothing (tested), so idle repos are free; a busy repo costs about 1,350 requests an hour at a round every 2 s (limit 5,000) | Webhooks (see Future) |
| Job caches | One Docker volume per repo at `~/.cache` for bun's packages, Playwright's browsers and the runner's tool cache; action archives shared by all repos, mounted read-only and written only by the app; bun linked where `setup-bun` looks; apt lists kept in the image | Downloads from GitHub are slow on the Mac: fundo's tests took 6 minutes with only bun's and Playwright's caches, 63 s with the tool cache and bun linked, and 35 s once nothing came from GitHub, against 59 s on `ubuntu-latest` with fundo's workflow, which caches nothing there (tested). diffpack's end-to-end job, which caches bun's packages on GitHub too: 363 s against 414 s. The price: a cache volume is state that later jobs run code from, so one job can plant code for the later jobs of its repo (see Security). One volume per repo keeps that inside the repo and costs every repo one slow first run; the speed is worth it to me | One volume for all repos (what the spike measured; one repo's job could plant code for every other repo); no caches (every job downloads from GitHub, minutes each); tools baked into the image (their versions differ per repo); `actions/cache` (also downloads from GitHub) |
| Live log | A fresh Mac folder per job mounted at the runner's `_diag` folder; the app opens each log page the runner writes there (a step's page until the next appears, the job's page until the end) and copies the job's page into the job's log file; step names and results from the runner's trace in `docker logs`; which job it is from the GitHub API; no job hooks; the image is unchanged | Nothing extra runs in the container, and the copy is the same as GitHub's log of the job (tested). The pages are the only place the runner writes a step's output | `docker logs` (holds the runner's trace, not the steps' output); the GitHub API's job log (404 while the job runs, tested); job hooks that write the job's details into the folder (they see no numeric job id and no result, add a "Set up runner" and a "Complete runner" step to every job's log, and the job can overwrite what they write); a hook that sets `BASH_ENV` so each step copies its output into the folder line by line (would be live, but would change how every `run` step runs and miss steps that are actions; not tried); a process in the container; a named Docker volume instead of a Mac folder (the app could not read it from the Mac without OrbStack-specific paths) |
| Docker access | A rootless Docker-in-Docker container for every job of a repo with Docker access (Docker's image, running Docker as the runner's uid), deleted with the job; the job container shares its network, gets its socket through a volume, and shares the work folder with it through a volume per job; the runner's `externals` in a read-only volume | Works like GitHub's runners for `services:` and `container:` (tested): published ports on `localhost`, no port clash with other jobs or other projects, nothing left on the Mac. The job sees only its own Docker, and a privileged container in it could not read the Docker VM's disk, raw or mounted, nor mount the Mac's files (tested). It costs one more image to publish, about 2 s more to start a job, and a fresh image download in every job | The Mac's Docker socket (works with the Docker VM's network, a work folder at the same path on the Mac and in the container, and the runner's `externals` in the Docker VM, but the job controls all of Docker and is in effect my Mac user, and leaves images and anonymous volumes behind); rootful Docker-in-Docker (works the same way, but a privileged container inside it mounted the Mac's file system, tested); the runner's container hooks (`ACTIONS_RUNNER_CONTAINER_HOOKS`, a program of my own that replaces the runner's Docker commands); no Docker access |
| GitHub account | Stay personal for now | No migration of repos and integrations | Free GitHub organization |
| Renovate | Weekly on Saturdays, shared with nightbar | Every weekday is already taken | Another day; no Renovate yet |
| Terraform | Not now | Extra state, tooling and secrets for little gain today | OpenTofu later |

## Future considerations

- **Workflow library (separate project: factory).** Reusable test and deploy workflows (bun tests, Cloudflare, Vercel, All-Inkl FTP) that my repos point to, so I stop repeating CI setup. Its workflows would use Backyard's `pick-runner` action.
- **Webhooks instead of asking.** GitHub sends a `workflow_job` event the moment a job is queued. The app would react instantly instead of after a few seconds, and make fewer API calls. It needs a public address for the Mac, for example a Cloudflare Tunnel, and a check of GitHub's webhook signature. A GitHub App would make this easier (one webhook for all repos).
- **Reservation endpoint.** Instead of checking the gate, the pick job asks the app directly through the tunnel ("can you take this?") and the app reserves a place in one step. This removes the overshoot. GitHub's OIDC tokens prove the request comes from my repos.
- **GitHub App instead of a personal token.** Short-lived tokens, installed per repo, and the natural base for webhooks.
- **GitHub organization.** One runner pool, organization secrets (one `RUNNER_STATUS_TOKEN`), rules for all repos at once.
- **Apple `container` as a second engine.** One VM per job for stronger separation. The app keeps the container code behind one interface (start, stop, logs) so another engine can be added.
- **Native macOS mode.** For repos that need macOS (Swift/Xcode builds), with a separate label such as `backyard-macos`.
- **A runner started ahead of time.** A one-time runner should wait for a job once it has connected (not tested), so the app could keep one connected runner per repo while the Mac has a free slot. A job would then start about 3 s after it is queued instead of about 14 s. It costs one waiting container per repo and changes how capacity is counted.
- **More app settings.** Pause on battery, priority per repo, CPU and memory per container.
- **Infrastructure as code.** OpenTofu for GitHub repo settings, Cloudflare and Vercel.

## To verify before building

1. **Answered (#9): an idle gate uses about 77 MB and almost no CPU; one runner install serves every gate through hard links; a gate never takes a job, and with a stub worker cannot run one; GitHub shows a killed gate offline after about 43 s, a cleanly stopped one after about 1 s; a gate outlives a killed parent unless a watchdog stops it.** Measured on the M3 Pro (12 cores, 36 GB), macOS 27.2.1, with actions/runner 2.338.2 for macOS arm64 (SHA-256 checked against the release notes) running natively, registered with the private test repo `philfreshman/backyard-test`. The scripts are in `spikes/gate-runner/`: `gate.sh` installs the runner and adds, starts, stops and removes gates; the others measure.
   - **One install, many gates** (`gate.sh add`). The runner keeps its registration and logs next to its own program and resolves symlinks first, so with a symlinked `bin/` the gate wrote its `_diag` into the shared install. A gate folder whose `bin/` holds hard links (`pax -rwl`) works: five gates ran at once from one 440 MB install, each folder adding about 44 KB. `externals/` is not needed. See "Gate runners" and "Decisions".
   - **No job picked up.** Registered with `--no-default-labels --labels backyard-gate`, the API lists only the custom label `backyard-gate` (not even `self-hosted`). With the gate online and idle for 5 minutes, jobs on `self-hosted`, `[self-hosted]`, `[self-hosted, macOS, ARM64]`, `[self-hosted, backyard-gate]` and `backyard` all stayed queued (then cancelled). Only a job on `runs-on: backyard-gate` reaches a gate: with the normal `Runner.Worker` it ran its step directly on macOS ("Darwin arm64"); with `Runner.Worker` left out, the gate hung as busy: the job stayed in progress for 8 minutes, also after the run was cancelled, until the gate was killed; with the stub worker the job failed within a second with "A Backyard gate never runs jobs." and no step ran.
   - **Memory and CPU** (`measure-idle.sh <count> 5 10`: samples every 10 s for 5 minutes after a minute to settle). An idle gate is one process, `Runner.Listener`, with no children. Footprint is what Activity Monitor shows as Memory; RSS also counts code pages that are shared.

     | | Footprint | RSS | CPU (% of one core) |
     |:--|--:|--:|--:|
     | 1 gate | 74 MB (highest 77 MB) | 110 MB | 0.1 % (0.32 s in 5 min) |
     | 5 gates | 386 MB in all, 77 MB each | 559 MB in all | 0.45 % in all |

     The watchdog adds about 9 MB RSS per gate (bash and `cat`).
   - **Offline after an unclean end** (`measure-offline.sh <name> 3 KILL`, status read through the REST API every 2 s). After `kill -9`: offline after 41, 43 and 43 s (median 43 s). After SIGTERM: offline after 1 s each time. A started gate is online after about 3 s, but one started right after a `kill -9` took 129 and 131 s, retrying "A session for this runner already exists" until GitHub dropped the old session. SIGINT is no use for stopping: a program started in the background by a script inherits it ignored.
   - **Mac sleep and network loss: needs Philip, tracked in #54** (not measured, because they need someone at the Mac). Steps: `spikes/gate-runner/gate.sh add spike-gate-1`, then `gate.sh start spike-gate-1` and wait until `gate.sh status spike-gate-1` prints `online`. (a) Sleep: note the time, choose Apple menu > Sleep, and from a phone or another computer reload `https://github.com/philfreshman/backyard-test/settings/actions/runners` until the gate shows Offline; note the time. Wake the Mac and time until `gate.sh status spike-gate-1` prints `online` again. (b) Network loss: note the time, turn Wi-Fi off (and unplug any cable), and reload the same page from the phone until the gate shows Offline; note the time. Turn Wi-Fi back on and time until `gate.sh status spike-gate-1` prints `online`. Finish with `gate.sh remove spike-gate-1`. Expected: offline after about 43 s, as after `kill -9`.
   - **Parent death** (`parent-death.sh <name>`, twice). A Node process stands in for the app and is killed with SIGKILL. If Node spawns `Runner.Listener` directly, the listener keeps running (its parent becomes `launchd`, PID 1) and the gate stays online. A process group does not help, because a crash or `kill -9` hits only the app, not its group. If Node spawns `watchdog.sh` with a pipe as its stdin, the listener ended 0.7 s after the kill and GitHub showed the gate offline after 1.3 and 1.4 s. Sending the watchdog SIGTERM or SIGINT, as the app does to stop a gate on purpose, stops the gate too; this was checked with a stand-in listener after review showed that a watchdog without a `trap` dies on SIGTERM and leaves the gate running.
2. **Answered (#8): a job container's runner is ready to connect to GitHub in about 0.2 s, cold or warm, so the container start adds nothing that matters.** Connecting and receiving the job are point 3. Measured on the M3 Pro (12 cores, 36 GB), macOS 27.2.1, OrbStack 2.2.5 (Docker Engine 29.8.2; its Linux VM has 16 GB), with the first job image: actions/runner 2.338.2 (Ubuntu 24.04), Node 26.13.1, bun 1.4.5, Chromium's libraries for Playwright 1.65.1. The image is 674 MB to download (compressed) and 2.04 GB of files once unpacked (`docker image ls` shows 2.72 GB because Docker's containerd image store also keeps the compressed download). The base image alone is 440 MB to download and 1.38 GB unpacked; on top of it the Playwright libraries add 317 MB, Node 234 MB and bun 107 MB. Medians of 5 runs of `spikes/job-image/measure-start.sh backyard-runner:spike 5`, each timing `docker run --rm` from its start:

   | | Cold | Warm |
   |:--|--:|--:|
   | Container started (`echo ready` prints) | 146 ms | 134 ms |
   | Runner's listener started (its first log line) | 193 ms | 159 ms |
   | **Runner ready** (listener has loaded its settings and would now connect to GitHub) | **209 ms** | **175 ms** |

   "Ready" is the listener logging `Is configured`: without a registration it stops there with "Not configured"; with a one-time registration it would connect to GitHub next. Connecting and receiving the job are network time, measured with real jobs in point 3. Cold means the image was just removed and loaded again from a `docker save` copy (as after a pull) and the Docker VM's page cache was dropped; macOS may still hold the VM's disk in its own cache, so the first job after a reboot of the Mac can be slower. Warm means the runs after one unmeasured warm-up. Five unrelated containers were running at the time. Pulling a new image version (674 MB for this image; about 715 MB for the current one, which also keeps apt's package lists, see point 3) is the one slow step; the app should pull it ahead of time, not when a job is waiting.
3. **Answered (#10): the core loop works: a job on `runs-on: backyard` ran green in a fresh container with a one-time runner, and the container and the registration were gone afterwards. fundo's tests are faster on the Mac only when a job downloads nothing from GitHub: 35 s on the Mac with the image and cache volume as now designed, against 59 s on `ubuntu-latest` and 66 s on `ubuntu-24.04-arm`. That is faster than fundo's current GitHub setup, not than GitHub at its best: fundo's workflow, run unchanged, caches nothing on GitHub's runners, while the Mac had warm caches. diffpack's end-to-end job, which caches bun's packages on GitHub too, is the fairer comparison: 363 s on the Mac against 414 s on `ubuntu-latest` from queued to done, its tests alone 271 s against 383 s. With only bun's and Playwright's caches, as first planned, it took 6 minutes, and 9 minutes without any cache, because bun, Node and actions come from GitHub's download servers, which are slow from the Mac. A job waits about 14 s on the Mac before it starts (2–5 s on GitHub).** Measured on the M3 Pro (12 cores, 36 GB), macOS 27.2.1, OrbStack 2.2.5 (Docker Engine 29.8.2), with the job image from point 2 (actions/runner 2.338.2, Node 26.13.1, bun 1.4.5) and the changes below, against the private test repo `philfreshman/backyard-test` and a throwaway branch of fundo, on a Saturday evening (20:00–22:00 UTC). GitHub's runners: `ubuntu-latest` is now the Ubuntu 26.04 image (20261129.15.1, x64), `ubuntu-24.04-arm` image 20261129.199.1, both with runner 2.338.2. The scripts are in `spikes/jit-runner/`: `poll.sh` is the loop, `job-times.sh` reads the times of a run's jobs from the API, `cache-actions.sh` puts actions into the cache volume.
   - **The loop** (`poll.sh <owner/repo>…`). Every few seconds it lists the repo's runs with status `queued` and `in_progress`, then each such run's jobs; a job that is `queued` with only the label `backyard` gets a registration from `generate-jitconfig` (label `backyard`, runner group 1) and a container (`docker run --detach -e ACTIONS_RUNNER_INPUT_JITCONFIG <image> ./run.sh`). The runner takes one job, the container exits about 0.5 s after the job, and the next round saves its log and removes it. GitHub deleted every used registration itself. The runner removes `ACTIONS_RUNNER_INPUT_JITCONFIG` from its environment and masks it, and a step that checks for it passed. In one run the two runners each took the other job than the one they were started for, which is fine: any matching job will do.
   - **Polling.** GitHub has no endpoint for waiting jobs across repos, so it is one set of requests per repo: `GET /repos/{owner}/{repo}/actions/runs?status=queued` and `?status=in_progress` (a run whose pick job has finished is `queued` again while its next job waits, tested with a stand-in pick job; it is `in_progress` while one job runs and another may still wait for a free slot), then `GET /repos/{owner}/{repo}/actions/runs/{id}/jobs` for each of those runs, whose jobs show `status` and `labels`. With `If-None-Match`, an unchanged answer is a 304, and `x-ratelimit-remaining` stayed the same: 60 conditional requests in 2 minutes (two repos, every 5 s) cost nothing, only the first 4 did. The ETag also depends on the request headers (another `Accept` header gave another ETag), so the app must send the same headers every time. While runs are going, their lists change and cost requests: about 9 % of the requests in a 30-minute session with three runs (61 of 665), and about 0.75 counted requests per round while jobs ran, which is about 600 an hour per busy repo at a round every 5 s, and about 1,350 an hour at the round every 2 s used for the last fundo row and for diffpack, against 5,000 an hour. At 2 s, three busy repos at once stay below the limit and a fourth would reach it, so the app polls more slowly when `x-ratelimit-remaining` gets low (a 5 s round adds about 2 s to a job's wait); idle repos cost nothing. A new job shows up in the `queued` list 2–4 s after its `created_at`. Each request took about 0.8 s from the Mac, so the app should send one repo's requests at once rather than one after the other. 3 of about 1,300 requests answered 502; the next round worked.
   - **Delay from "queued" to "started"** (GitHub's `created_at` to `started_at` of the job): 11–21 s on the Mac, median 14 s (24 jobs), 2–3 s on `ubuntu-latest`, 5 s on `ubuntu-24.04-arm`. The Mac's part, from the container logs: the poll noticed the job 4.5–9 s after `created_at` (a round every 5 s, or every 2 s plus 1.6 s for the requests), `generate-jitconfig` took 1.1–1.7 s, `docker run` 0.2 s, the runner needed 2.8–3.4 s to connect to GitHub ("Listening for Jobs") and got the job 2.7–3.0 s after that. About 7 s of it is the one-time runner itself, so polling faster can save at most a few seconds. For a job that `needs` another one, such as the real jobs after a pick job, GitHub's `created_at` is the start of the run, not the moment the job could start, so the app should time a job's wait from when it first sees it queued.
   - **fundo's tests** (the `unit` and `e2e` jobs of fundo's `test.yml`, copied unchanged into a workflow on the branch `spike/backyard`, the two jobs running side by side; medians of 3 runs, in seconds; "suite" is from the first job queued to the last job done):

     | | Suite | Unit job | E2E job |
     |:--|--:|--:|--:|
     | Mac, image from point 2, no cache volume | 531 | 464 | 513 |
     | Mac, image from point 2, cache volume with bun and Playwright caches | 369 | 357 | 302 |
     | Mac, bun linked for setup-bun, cache volume with bun, Playwright and tool caches | 63 | 31 | 50 |
     | **Mac, as designed now: also action archives in the cache volume, apt lists in the image, a round every 2 s** | **35** | **17** | **23** |
     | `ubuntu-latest` | 59 | 28 | 57 |
     | `ubuntu-24.04-arm` | 66 | 24 | 61 |

     The work itself is faster on the Mac: in the last Mac row `bun install` takes 1 s (10–12 s on GitHub), Playwright's Chromium step 2–3 s (18–32 s), the end-to-end tests 9–10 s (13–19 s) and the unit tests 5–6 s (6–8 s). What made the other Mac rows slow is downloads from GitHub's servers, which run at 0.4–0.7 MB/s from this Mac (measured with curl on release downloads and `codeload.github.com`; Cloudflare, nodejs.org and npm gave 4–36 MB/s at the same time): `setup-bun` took 2–5 minutes to download bun (51 MB), `setup-node` 40 s to 7 minutes for Node 22, "Set up job" up to 29 s for three actions, and `apt-get update` in `playwright install --with-deps` 5–39 s (median 10 s in 10 jobs, once 89 s; 37 MB from Ubuntu's servers, 1.7 MB/s in one check), against 4–11 s on GitHub's runners and about 1 s once the image kept the lists. Runs 1–3 of the first row were 336, 531 and 732 s. In the second row (467, 369 and 245 s) the caches made `bun install` 1–2 s and the Chromium step 6–16 s, but `setup-bun` and `setup-node` still downloaded for 2.5–4 minutes and 13 s–3 minutes. The changes that took these downloads away are in "The job image" and "Decisions". The third row's runs were 63, 55 and 94 s, the last one slowed by "Set up job" (29 s) and `apt-get update`; the fourth row's 33, 35 and 38 s.
   - **diffpack's end-to-end tests** (the `e2e` job of diffpack's `ci.yml` at its `main` commit `914ed88`; diffpack is public, so no runner may be registered there, and `diffpack-e2e.yml` in `philfreshman/backyard-test` checks out that commit and runs the same steps without the report upload. Its `actions/cache` step for bun's packages runs only on GitHub's runner, since the Mac keeps them in the cache volume. The Mac job and the `ubuntu-latest` job ran side by side, the Mac with the image and cache volume as designed now and a round every 2 s; one unmeasured warm-up, then medians of 3, in seconds; Saturday 21:56–22:28 UTC):

     | | Queued to done | Waited | `setup-bun` | `bun install` | Chromium step | Tests (`bun run test:e2e`) |
     |:--|--:|--:|--:|--:|--:|--:|
     | Mac, as designed now | 363 | 13 | 66 | 0–1 | 2 | 271 |
     | `ubuntu-latest` (with `actions/cache` for bun's packages, 2–3 s) | 414 | 2 | 1 | 0–1 | 20 | 383 |

     The test step builds the app and runs 257 Playwright tests in one worker; many of them download real archives from npm, crates.io, the Go module proxy and PyPI (and Packagist's through diffpack's own proxy) and diff them in Chromium. It took 269–272 s on the Mac and 383–515 s on `ubuntu-latest`. A diagnostic run of the same job with download checks and test times per spec file (`diffpack-e2e-detail.yml`; its tests took 264 s on the Mac and a slow 516 s on `ubuntu-latest`) shows where that time goes. The registries deliver less to the Mac than to GitHub's runners: npm 10 MB/s against 54 MB/s, the Go proxy 11 against 18 MB/s, PyPI 2.1 against 28 MB/s (a 19 MB archive in 9 s against 0.7 s), and a 0.8 MB crate in 0.45 s against 0.07 s. GitHub's release servers gave the Mac 1.7 MB/s (GitHub's runner: 148 MB/s). Even so, every spec file ran 1.5–2.9 times faster on the Mac, also those that download and diff the most archives (`all-files` 74 s against 115 s, `parity` 28 against 41 s), and those that only render the app (`theme`, `tokens`, `design-gallery`) about twice as fast. So the test step is mostly browser and diff work, where the M3 Pro is faster; the slower registry downloads only narrow its lead. The one download from GitHub that is left costs the Mac a minute: diffpack asks for bun 1.4.4 and the image has 1.4.5, so `setup-bun` restores bun 1.4.4 from GitHub's Actions cache in every job, 52 MB in 63–67 s on the Mac and 1 s on GitHub's runner (the warm-up downloaded it from GitHub's releases in 27 s and saved it to that cache in 20 s). With the same bun as the image the Mac would take about 300 s. The rest of the setup is a few seconds on both. Versions: diffpack's bun 1.4.4 and Playwright 1.65.1 (Chromium v1255, Chrome for Testing 159.0.8154.6); `ubuntu-latest` image 20261129.15.1 (Ubuntu 26.04.1), runner 2.338.2; the Mac as above. Runs: warm-up 47573967862, measured 47574708759, 47575409556 and 47576342868, a diagnostic run 47577034876.
   - **The first run into an empty cache volume is slow**: 17 minutes (1,018 s) for the third row's setup and 8 minutes (476 s) for the second row's. Besides the downloads above, in the third row's first run `bun install` took 11 minutes in one of the two jobs (590 packages); the other job, which started a little later, took 1 s, and in the second row's first run it took 18–21 s, so the network is the likely cause, not the volume. Both jobs of that run downloaded Node 22 into the shared tool cache at the same time without breaking.
   - **Not measured:** `ubuntu-latest` with fundo caching bun's packages and the browser itself (`actions/cache`), which would make GitHub faster too (diffpack's job caches bun's packages, but not the browser); the per-repo cache volumes and the read-only action archives of the current design; and other times of day, since GitHub's download speed from this Mac may vary.
4. **Answered (#11): the runner writes a running job's output to `_diag/pages/`, one file per step and one for the whole job, 4 KB at a time and the rest when the step or the job ends, and deletes each file about half a second after that. A Mac folder mounted at `_diag` makes them readable from the Mac with nothing extra in the container and no change to the image; a script that opens each file as it appears and keeps it open followed a job live, and its copy of the job's file was the same as GitHub's log of the job. Job hooks are not needed, and `docker logs` has the runner's trace (current step, results) but not the steps' output.** Measured on the M3 Pro, macOS 27.2.1, OrbStack 2.2.5 (Docker Engine 29.8.2), with the job image from point 3 (actions/runner 2.338.2), against `philfreshman/backyard-test`, whose `live-log.yml` job prints for about two minutes in six steps: a line every 2 s for 30 s, 2,000 lines at once and then 10 s of quiet, three lines to stderr in a group with a warning, a masked value, a step that writes into `_diag`, and a line every 3 s for 60 s. The containers came from `spikes/jit-runner/poll.sh` with `DIAG_DIR` set (each container gets `$DIAG_DIR/<container name>` mounted at `/home/runner/_diag`); `spikes/live-log/tail-job.sh <container> [complete log]` follows the log. Run 47579070740.
   - **Where and in what form** (from the runner's source, `src/Runner.Common/Logging.cs` at v2.338.2, and confirmed in the folder). Every line a step prints goes to `_diag/pages/<timeline id>_<record id>_<n>.log` of its step and again to the page of the whole job, whose record id is the "Job ID" in the runner's trace. The runner's own "Set up job" and "Complete job" parts have pages too. A page holds up to 8 MB; then `<n>` counts up. Each line is `<UTC time with 7 decimals>Z <text>` (`2026-12-05T22:50:11.7449645Z slow line 1 of 15`), stderr is mixed in, masked values are already `***`, and the runner's markers (`##[group]`, `##[endgroup]`, `##[warning]`) and ANSI colour codes are in the text; each page starts with a UTF-8 byte order mark. The same lines go to `_diag/blocks/` in 2 MB blocks for GitHub's newer log service; the app can ignore them. `_diag` also gets the runner's trace (`Runner_*.log`, `Worker_*.log`, the same as `docker logs`; registration and tokens masked as `***`).
   - **How live.** The runner writes through a 4 KB buffer it never flushes on its own, so a page grows in 4,096-byte pieces and gets the rest when it is closed: a step's page when the step ends, the job's page when the job ends. Lines in a 4 KB piece reached the Mac 0.1–0.2 s after the runner wrote the piece, and a step's last lines 0.15–0.3 s after the step ended. A step printing a line every 2 s showed nothing for its 30 s and then all 15 lines at once; the 2,000-line burst came as it was printed except its last piece, which waited for the step's end 10 s later. The job's page lags more, because it is closed only at the end of the job; that is why the live view follows the step pages. Upload and delete: each page was gone within 0.5–0.8 s after its step's last line, the job's page within 0.5 s after the job's (a script looked at the folder about every 0.3 s). GitHub's API has no log while the job runs: `GET /repos/{owner}/{repo}/actions/jobs/{job_id}/logs` answered 404 ("BlobNotFound") during the run and the complete log after it.
   - **Reading from the Mac** (Q2). A host folder mounted with `--volume <folder>:/home/runner/_diag` works without changes to the image: OrbStack shows the folder to the container as owned by `runner`, the runner created `pages/` and `blocks/` in it, and on the Mac the files belong to me. The runner deletes its pages, so the script opens each new page and keeps it open; reading the open file after the runner deleted it worked, also when the runner's last write came just before the delete. It looks at the folder every 0.2 s and caught all nine pages, including three steps that started within 20 ms of each other. The job's page, opened at the start and read at the end, was line for line the same as GitHub's log of the job (2,098 lines). The app should watch the folder (`fs.watch`) and also look every fraction of a second, since a short step's page lives under a second; a step page it misses is still in the job's page. Only tested with OrbStack; Docker Desktop and Colima may show a mounted folder with another owner.
   - **Job hooks** (Q3). With `ACTIONS_RUNNER_HOOK_JOB_STARTED` and `_COMPLETED` set, the hooks ran as `runner` in the job's workspace and could write into the mounted folder. They see `GITHUB_REPOSITORY`, `GITHUB_RUN_ID`, `GITHUB_RUN_ATTEMPT`, `GITHUB_RUN_NUMBER`, `GITHUB_JOB` (the job's key in the workflow file, not its numeric id), `GITHUB_WORKFLOW`, `GITHUB_WORKFLOW_REF`, `GITHUB_REF`, `GITHUB_SHA`, `GITHUB_EVENT_NAME`, `GITHUB_ACTOR`, `RUNNER_NAME` and the event file, but no numeric job id, and the completed hook does not see the job's result. Each hook adds a step ("Set up runner", "Complete runner") with "A job started hook has been configured by the self-hosted runner administrator" to the job's log. Not used: the app gets the same and more from the jobs list it already polls (a job's `runner_name` is the container's runner name, and the job has its id, run, workflow, branch and result), and what a hook writes into the folder, the job can overwrite.
   - **`docker logs`** (Q4). The job image inherits `ACTIONS_RUNNER_PRINT_LOG_TO_STDOUT=1` from GitHub's runner image, so the container's output is the runner's trace: about 2,500 lines (280 KB) for this job, with the job message (each step's id and name, masked values as `***`), "Job ID", "Processing step: DisplayName='…'", "Step result", "Job result after all job steps finish", but not one line of the steps' output. So it is the live source for the current step and the result, not a fallback for the log; the fallback for the log is GitHub's API after the job.
   - **Security.** A step wrote a file and a symlink to `/etc/hosts` into `_diag`; on the Mac the symlink points to the Mac's own `/etc/hosts`. With test containers, the script skipped a page that was a symlink to `/etc/passwd` and one that was a FIFO, refused a `pages` folder swapped for a symlink, stopped opening pages at its cap, and cut a 330 KB job page at a 1,000-byte cap. What the app must do with the folder is in "Security".
   - **A bug in the spike's loop.** `poll.sh` checked whether a runner had a job with `docker logs | grep -q`. `grep -q` stops reading at the first match, so with a long trace `docker logs` died of SIGPIPE, `pipefail` turned that into "no job", and the loop stopped a busy runner after its 60 s grace (the first run's last step failed with exit code 143). Fixed in the script; the app must not judge a runner idle from a read that can break off.
5. **Answered (#12): `services:` and `container:` jobs work on the Mac, but not with the Mac's Docker socket alone. With only the socket mounted, Docker itself works (the service starts and turns healthy) and all three test jobs fail: the steps cannot reach the service on `localhost`, and `container:` jobs find their work folder and the runner's Node empty, because the runner hands Docker paths that exist only in its own container. A rootless Docker-in-Docker container per job, which the job container shares its network and work folder with, ran all three green and leaves nothing on the Mac. With the Mac's socket, a job is in effect my Mac user; with rootless Docker-in-Docker it sees only its own Docker and could not reach the Docker VM or my files. The job image needs no change.** Measured on the M3 Pro, macOS 27.2.1, OrbStack 2.2.5 (Docker Engine 29.8.2), with the job image from point 3 (actions/runner 2.338.2; docker CLI 29.9.2 and buildx 0.38.1 from GitHub's runner image, `runner` in its `docker` group), `docker:29.10.1-dind` and `docker:29.10.1-dind-rootless`, against `philfreshman/backyard-test`, whose `docker-access.yml` (copy in `spikes/docker-access/`) has three jobs: `services` (a `postgres:17-bookworm` service with a random published port, queried with `psql -h localhost`), `container` (`container: postgres:17-bookworm`, `actions/checkout`, a file written into the workspace) and `container-services` (both, the service queried by its name). The same workflow on `ubuntu-latest` passed (run 47580876039). `spikes/jit-runner/poll.sh` with `DOCKER_ACCESS=socket`, `socket-host`, `dind` or `dind-rootless` starts the containers; `spikes/docker-access/reach.sh` checks what a job can reach; `spikes/docker-access/build-dind-rootless.sh` builds the rootless image used.
   - **The Mac's socket alone** (`DOCKER_ACCESS=socket`, run 47581383570). The socket is `root:root` with mode 660 inside a container on OrbStack, so the runner user needs `--group-add 0` (the job image's `docker` group, 123, does not match). Then all three jobs failed: `services` with "connection refused" on `localhost:<port>` (the port is published in the Docker VM, not in the job container), `container` with "/__e/node24/bin/node: no such file or directory" in `actions/checkout`, and `container-services` with "cannot open /__w/_temp/….sh". The runner mounts `/home/runner/_work` at `/__w` and `/home/runner/externals` at `/__e` into a job container (`MountWellKnownDirectories` in `src/Runner.Worker/ContainerOperationProvider.cs` at v2.338.2), and Docker found or created those folders, empty, in its own VM. Docker actions mount the work folder the same way. Each postgres container also left an anonymous volume on the Mac (the runner removes containers without `--volumes`), and the image stayed.
   - **The Mac's socket with matching paths** (`socket-host`, run 47581543017): all three green, jobs 11–13 s. It needed the Docker VM's network for the job container (`--network host`, so published ports are on its `localhost`), a work folder that has the same path on the Mac and in the container (a Mac folder mounted at its own path, and that path as `work_folder` in `generate-jitconfig`, which takes an absolute path; OrbStack shows Mac folders to Docker at their Mac paths), and the runner's `externals` copied into the Docker VM at `/home/runner/externals`. "Initialize containers" took 2–5 s, because the image was already in the Mac's Docker. Not used, because of what the job can then reach (below), and because fixed ports such as `5432:5432` would clash with other jobs and with other projects' containers on the same Docker.
   - **Docker-in-Docker per job** (`dind`, run 47581649257, and 47629219716 after the review fixes to `poll.sh`): all three green, jobs 21–23 s. The dind container answered 0.5–0.6 s after `docker run`; creating its volumes and starting it added about 1–2 s per job in the spike, which creates them one after the other. The job container joins its network, mounts its socket from a shared volume (`DOCKER_HOST`), and shares the work folder volume at `/home/runner/_work`; the runner's `externals` come from a volume mounted read-only in the dind container. `docker ps` in the job showed 1 container, 1 image and 1 volume, its own. Each job pulled `postgres:17-bookworm` itself (7–8 s with three jobs at once), so "Initialize containers" took 10–18 s (10–14 s on `ubuntu-latest`). After the job, deleting the dind container and its volumes left nothing behind. The dind image declares `/var/lib/docker` as a volume, so the app must delete the container with its volumes (or name that volume itself).
   - **Rootless Docker-in-Docker** (`dind-rootless`). With Docker's image as it is (Docker runs as uid 1000), `services` passed and both `container:` jobs failed at "Initialize containers" with "mkdir /home/runner/_work/_actions: permission denied" and "mkdir /home/runner/.cache: permission denied" (run 47582017607): Docker may not create folders in the runner's (uid 1001) work folder. With the image changed to run Docker as uid 1001, all three passed (runs 47582153194 and 47582448456, and 47629107844 after the review fixes), with the same times as rootful dind. All green rootless runs used that build: `spikes/docker-access/build-dind-rootless.sh` builds it as `backyard-spike-dind-rootless`, which is `poll.sh`'s default image for `dind-rootless`, and `poll.sh` reads Docker's uid from the image to give the shared volumes that owner. Rootless Docker still needs its container to run `--privileged`. If the dind container does not start or its Docker does not answer within 30 s, `poll.sh` starts no job container and deletes the registration (tested with an image that exits at once).
   - **What a job can reach** (`reach.sh socket|dind|dind-rootless`, every check read-only and printing only names or counts). With the Mac's socket: every container, image and volume of the Mac's Docker, another repo's cache volume, the whole home folder through a bind mount, and a privileged container that sees the Docker VM's disks, reads the disk that holds every Docker volume raw (`head -c 4096 /dev/vdb1`), and mounts both that disk and, through OrbStack's file sharing (`mount -t virtiofs mac`), the Mac's whole file system, without any volume option. With rootful dind: only its own Docker, and no Mac folders through bind mounts, but a privileged container inside it read the same disk raw and mounted it and the Mac's file system. A separate command, not part of `reach.sh`, showed that this is not only reading: a privileged `busybox` container in the rootful dind's Docker mounted `virtiofs mac` writable and wrote a file into a scratch folder on the Mac. With rootless dind: only its own Docker, bind mounts of Mac paths failed, the raw read was refused ("Permission denied") and both mounts were refused ("permission denied"). What this means is in "Security" and the Repos screen's warning text.
6. **Answered (#13): the app needs a fine-grained token with Actions, Administration and Secrets (each read and write) and Metadata (read-only) on the repos it serves; `RUNNER_STATUS_TOKEN` needs Administration (read-only) and Metadata only. Every endpoint the design uses works with fine-grained tokens, so no classic token is needed. Not yet tried with a token that has only these permissions (needs Philip, below).** The calls, their permissions and the setup steps are in "GitHub access", from [GitHub's list of permissions per endpoint](https://docs.github.com/en/rest/authentication/permissions-required-for-fine-grained-personal-access-tokens) (read 2026-12-06). The catch is "Administration: write": runners need it, and it also lets the token change settings and delete the repo (see "Security").
   - **Every call tried** against `philfreshman/backyard-test` with gh's own login, which has full `repo` access, so this shows that the calls work, not that the permissions suffice: the queued and in-progress runs, a run, its jobs and a job; the runners; a registration and a removal token (values not printed); `generate-jitconfig` with an unused label, the new runner (offline) read and deleted; the public key, a placeholder secret set with `gh secret set`, read and deleted; and on a run of `gate-control.yml`, whose job waits for a `backyard-gate` runner that was not running and so never starts or costs anything: cancel (202; the run was `cancelled` within seconds), re-run (201; attempt 2 queued) and cancel again. "Require approval for all outside collaborators" answered 422 on the private repo: it exists for public repos only. With gh's login GitHub sends no `x-accepted-github-permissions` header, which names the permissions a call needs; it sends it for fine-grained tokens. `spikes/token-permissions/check.sh` makes all these calls, prints each status and that header, cleans up after itself, and checks two calls the token must not be able to make (the repo's files and its Actions variables).
   - **Confirm with a token that has only these permissions: needs Philip, tracked in #54** (an agent may not create tokens). (1) Open `https://github.com/settings/personal-access-tokens/new?name=backyard-permission-check&expires_in=1&actions=write&administration=write&secrets=write&metadata=read`, choose "Only select repositories" > `backyard-test`, check that the form shows Actions, Administration and Secrets "Read and write", Metadata "Read-only" and nothing else, and generate the token. (2) In the Backyard checkout: `read -rs GH_TOKEN && export GH_TOKEN` (paste the token, Enter; it stays out of the shell history), then `spikes/token-permissions/check.sh philfreshman/backyard-test gate-control.yml`. Expected: every line `ok`, the "needs" column naming only `actions`, `administration`, `secrets` or `metadata`, the last two calls refused, and "All checks passed.". (3) The same for the status token: generate one from `https://github.com/settings/personal-access-tokens/new?name=backyard-status-check&expires_in=1&administration=read&metadata=read` for `backyard-test`, put it in `GH_TOKEN` the same way, then `gh api repos/philfreshman/backyard-test/actions/runners --jq .total_count` must print a number and `gh api -X POST repos/philfreshman/backyard-test/actions/runners/registration-token --jq .expires_at` must be refused (403). (4) `unset GH_TOKEN` and delete both tokens under Settings > Developer settings > Fine-grained tokens. Write the outcome here.
7. **Answered (#13): all three are fine for Backyard as long as it runs only repos I work on in my free time. OrbStack is free for personal use; "freelance, business, and commercial use" needs a license at 8 USD per user per month ([OrbStack FAQ](https://docs.orbstack.dev/faq)). Docker Desktop is free for personal use, education, non-commercial open source and companies with fewer than 250 employees and less than 10 million USD a year in revenue ([Docker Desktop license](https://docs.docker.com/subscription/desktop-license/)). Colima is MIT-licensed and free for any use ([abiosoft/colima](https://github.com/abiosoft/colima)). All read 2026-12-06.** So OrbStack stays. What counts is the work a job does, not whether its repo is mine or private: a free-time project is personal use, a website I am paid to build is freelance work, even in my own repo, and anything for my employer is business use. The day Backyard runs such a repo, OrbStack needs a license, or the Mac switches to Colima (Docker Desktop is also free if the client or employer is small enough). Backyard only talks to the Docker API, so a switch costs a re-test of Docker access and of the mounted `_diag` folder's owner, both tested with OrbStack only. Whether any repo I plan to add besides fundo is paid work: needs Philip, tracked in #54.
8. Current state of GitHub's announced fee for self-hosted runners in private repos.
9. Whether `node:sqlite` is stable in the Electron version we use (else `better-sqlite3`).

## Roadmap

1. **Repo setup:** bun workspace, tooling (Vite+, fallow, husky, actionlint, zizmor), CI with "All checks passed", branch-name check, Renovate, AGENTS.md.
2. **Spike:** answer "To verify" points 1–5, build the first job image.
3. **`pick-runner` action and job image publishing:** action with tests, first `v1` release, image published to GHCR, and the rootless Docker-in-Docker image for Docker access next to it (#52).
4. **Core and CLI:** add repos, gate runners, polling with the trust check of waiting jobs (a test for each event type, see "Security"), container per job, stopping extra waiting runners, capacity rules, history. Then switch fundo to the action and retire its old `fundo-mac` runner (the old runner keeps working until then, because the action only sees Backyard's gates).
5. **Electron app:** main window with jobs, live logs, history, repos and settings; drain on quit, keep awake.
6. **Menu bar icon (optional):** status summary and quick actions.
7. **Later:** items from "Future considerations".
