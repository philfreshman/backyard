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

Otherwise the jobs run on `ubuntu-latest`. Checking runner status needs a token with "Administration: read" (`RUNNER_STATUS_TOKEN` secret, as in fundo). Without the secret the jobs go to GitHub.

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

1. **Asks GitHub every few seconds** whether jobs labelled `backyard` are waiting in any of my repos. It uses conditional requests: when nothing changed, GitHub answers "not modified", which does not count against the API limit.
2. When a slot is free, it asks GitHub for a **one-time (JIT) runner** registration for that repo.
3. It starts a **fresh Docker container** from the job image, with that registration.
4. The runner takes one job, runs it, and exits. The app deletes the container.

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
        A->>C: start fresh container with one-time runner
        C->>W: take job, run it, report result
        A->>C: delete container
    else Mac full, offline or untrusted event
        P-->>W: runs-on: ubuntu-latest
    end
```

### Docker

- The app talks to the Docker API (with the `dockerode` library), so it works with any Docker-compatible tool on the Mac: OrbStack (installed today), Docker Desktop or Colima.
- On macOS, all containers run inside one Linux VM that the Docker tool manages. Containers are separated from each other and from my Mac, but less strongly than separate VMs. This is fine because only trusted events reach the Mac.

### The job image

- Based on GitHub's official runner image (`ghcr.io/actions/actions-runner`; arm64 on the Mac, x64 in CI), with bun, Node and Playwright's Linux dependencies pre-installed, so jobs do not download them every time.
- Node and bun come from their official releases, checked against each release's SHA-256 list. Playwright's Linux dependencies are only Chromium's (what fundo uses); the browser itself is not in the image but downloaded into the cache volume. A job that needs Firefox or WebKit installs their libraries itself with `sudo`.
- The Dockerfile picks the Node and bun downloads by architecture, so the same file builds for arm64 (the Mac) and x64 (GitHub's Ubuntu runners, where the Docker integration tests run).
- Built from `images/runner/` by Backyard's CI and published as a public image, `ghcr.io/philfreshman/backyard-runner`. The app pulls a pinned version; Renovate proposes updates.
- A cache volume is shared between containers (bun and Playwright caches) to keep installs fast.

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
- **Repos:** add a repo (registers its gate and sets `RUNNER_STATUS_TOKEN`), gate status, token status, Docker access per repo, pause or resume a repo.
- **Settings:** capacity (max parallel jobs, Offline/Queue, max total jobs), app (start at login, menu bar icon, keep awake, drain on quit), GitHub (token, how often to check), Docker (engine, job image, cache volume).

### Menu bar icon (optional)

Off by default; turned on in Settings. It is a small summary, not the main UI: an icon that shows the state (idle, number of running jobs, paused, offline or error), and a menu with running and waiting jobs plus "open backyard", "pause" and "quit (drains queue)". Settings choose what the icon shows (icon only, running count, or running/waiting).

### Where the data comes from

- The runner's job hooks (`ACTIONS_RUNNER_HOOK_JOB_STARTED` / `_COMPLETED`) report repo, run and workflow to the app.
- The container's output and the runner's log files for the running job (to verify: `_diag/pages/`, made readable by mounting a folder per job).
- The GitHub API for run links and final results.

### Storage

Everything lives in the app's data folder (`~/Library/Application Support/backyard/`). There is no database server.

| Data | Where | Why |
|---|---|---|
| Settings (capacity, menu bar, polling…) | JSON file | Small, rarely changes |
| Repo list | JSON file | Small |
| GitHub token | macOS keychain, through Electron's `safeStorage` | Secret |
| Runner program for the gates, and one folder per gate | `runner/<version>/` and `gates/<owner>/<repo>/` | A gate folder holds the gate's registration, including its private key, so it stays on the Mac and out of any repo. The app deletes it when it removes the gate |
| Running and waiting jobs, gate status | Memory only | Live state. GitHub is the source of truth, so after a restart the app asks again |
| Job history | SQLite (one file) | Grows every day; the History screen filters and pages through it |
| Job logs | Plain text files, one per job | Can be large. History stores only the file path. Logs older than N days are deleted (setting) |

Backyard keeps its own history because GitHub does not know the Backyard-specific parts: whether a job ran on the Mac or on GitHub, why it went to GitHub (Mac full, fork PR, drained on quit), and how long it waited in the queue.

SQLite is reached through `better-sqlite3`, or Node's built-in `node:sqlite` if it is stable in the Electron version we use. Drizzle (typed queries in TypeScript) is optional; history is only one or two tables.

## GitHub access

- **The app** uses one fine-grained personal access token, stored in the keychain. It needs to register runners, read, cancel and re-run jobs, and set repo secrets (exact permissions: see "To verify").
- **`RUNNER_STATUS_TOKEN`** in each repo is a separate token that can only read runner status ("Administration: read"). A leaked repo secret can then do nothing else.

## Versions and releases

- semantic-release (like diffpack) tags releases `v1.2.3` from Conventional Commits, and moves a `v1` tag along, for the `pick-runner` action that other repos use. A breaking change to the action becomes `v2`.
- The job image is published by CI with a version tag; the app pins one.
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

- Untrusted events (fork pull requests, Dependabot) never run on the Mac (pick-runner rule).
- A gate cannot run a job: its `Runner.Worker` is a stub that fails any job that names `backyard-gate`, so nothing ever runs on macOS outside a container. Gates are registered with `--disableupdate` and must stay so, because a self-update would bring back the real `Runner.Worker`; the app updates them itself (see "Gate runners").
- Every job runs in its own fresh container, deleted afterwards. It cannot see my home folder, SSH keys or keychain, because nothing from the Mac is mounted except the cache volume.
- **Docker access is off by default.** Jobs that use `services:` or `container:` need access to Docker itself, which gives them control over Docker on the Mac. This is a per-repo setting, only for my own repos.
- Backyard holds no secrets. The app keeps its GitHub token encrypted with Electron's `safeStorage` (backed by the macOS keychain).

## Known limitations

- **Personal GitHub account.** Runners can only be registered per repo (account-wide runners need an organization). The app handles this: one gate per repo, one-time runners per job. `RUNNER_STATUS_TOKEN` must be set in every repo (the app can do it).
- **arm64 vs x64.** The containers are arm64 Linux, `ubuntu-latest` is x64. Most JS tooling does not care. Option: fall back to `ubuntu-24.04-arm` so both paths use the same CPU type.
- **Shared Docker VM.** Job containers are less separated from each other than separate VMs. Acceptable because only trusted events run on the Mac.
- **Electron size.** The app uses roughly 150–300 MB of RAM. Irrelevant on this Mac.
- **Small overshoot.** Two workflows can check the gate in the same second, and one workflow run can contain several jobs. So the queue can briefly hold one or two jobs more than the limit. They just wait a bit longer.
- **Polling delay.** A waiting job can take a few seconds until the app notices it.
- **Gate offline delay.** When a gate ends without a clean stop (the Mac crashes, or the gate's own process is killed), GitHub shows it online for about 43 s more. Pick jobs in that window send work to the Mac, and it waits there until the Mac is back. A gate started again in that state needs about 2 more minutes to come online, because GitHub still holds its old session. A crash of the app itself does not cause this: the watchdog stops the gates cleanly within a second or two. Mac sleep and network loss are still to be measured (see "To verify").
- **Gate memory.** Each idle gate uses about 77 MB (what Activity Monitor shows), so ten repos cost about 0.8 GB. Its CPU use is close to zero.
- **Gate updates by the app.** Gates are registered with automatic updates turned off, because a self-update would replace the gate's `bin/` and bring back the real `Runner.Worker`. The app has to update them within 30 days of each runner release, or the gates are expected to stop working and every job silently goes to GitHub. A Renovate bump of the runner version reaches the Mac only when I rebuild the app, so the app warns before the deadline.

## Decisions

| Topic | Decision | Why | Alternatives considered |
|---|---|---|---|
| Scope | Runner only; the workflow library is a separate project (factory) | Focus on one idea first | Workflow library and runner in one repo |
| Pick-runner | Composite action in Backyard, `@v1` | One shared file, each repo keeps control of its own jobs | Reusable workflow in Backyard; copying the logic into every repo |
| Repo visibility | Public | Public repos cannot use actions from a private repo | Private with "Accessible from repositories owned by the user" (private repos only) |
| Where jobs run | Fresh Linux container per job | Clean state every job, matches the Ubuntu fallback, isolated from my files, no port clashes between parallel jobs | Native macOS with a separate user; one long-running Ubuntu VM; one VM per repo |
| Container technology | Docker API (OrbStack, Docker Desktop or Colima) | Familiar, mature, official runner image, path to `services:` support | Apple `container` (stronger separation, but young and Swift-centric); Tart (Tartelet is unmaintained) |
| App technology | Standard Electron desktop app + TypeScript + React, menu bar icon optional | My own stack, so I can read and maintain it | Swift + SwiftUI (I don't know Swift); Tauri (Rust backend) |
| Where core runs | Electron main process; window via IPC, CLI via local socket, shared Zod messages | One thing to install; "app running" = "Backyard available" | Separate background service (launchd); no CLI |
| Core structure | Zones (rules, adapters, app) enforced by fallow; adapters passed in | Testable rules, no tangles, same approach as diffpack | Feature folders without import rules |
| Styling | Plain CSS with CSS variables | Small custom look, same as nightbar and diffpack | Tailwind 4 |
| Font | JetBrains Mono | Readable in logs, as in the mockups | Geist Mono |
| Build | electron-vite + electron-builder | Well-known Electron setup, fewer surprises | Vite+ with electron-builder; Electron Forge |
| GitHub sign-in | Fine-grained personal token; GitHub App later | Quick to set up; adapter allows the switch | GitHub App from the start |
| Job image | Built in CI, published to GHCR, pinned by the app | Repeatable and versioned | Built on the Mac |
| Job image contents | Node (current LTS line) and bun from their official releases; only Chromium's libraries for Playwright | A leaner image, and Chromium is what fundo tests with | NodeSource's apt repository; the libraries for all three Playwright browsers |
| Releases | Tags for the action only; app built from source | Other repos depend only on the action | Also release the app |
| Window tests | Playwright in a browser against a fake core | Fast, stable, runs on GitHub's Ubuntu runners | Real Electron app; both |
| Accept signal | Per-repo gate runner | Needs nothing outside GitHub; GitHub takes it offline if the Mac disappears | Reservation endpoint through a tunnel (see Future) |
| Gate install | One shared runner install; each gate folder's `bin/` holds hard links to it | About 44 KB of disk per gate; symlinks do not work, because the runner resolves them and would keep every gate's registration in the shared install | A full copy per gate (440 MB each); APFS clone copies (`cp -c`, also free on disk but less obvious) |
| Gate safety | A stub `Runner.Worker` in each gate folder | A job that names `backyard-gate` fails within a second and runs nothing (tested) | Trusting that no workflow names the label; leaving `Runner.Worker` out (the gate then hangs as busy) |
| Gate lifetime | A watchdog per gate that stops it when the app's pipe closes; leftover gates stopped on start | Also works when the app crashes or is killed: the gate is offline about 1.5 s later (tested) | Plain child process (outlives the app and stays online); a process group (a crash kills only the app, not its group); a launchd service (runs without the app) |
| Noticing waiting jobs | Ask GitHub every few seconds | Simple, free, no public address needed | Webhooks (see Future) |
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
   - **Mac sleep and network loss: needs Philip** (not measured, because they need someone at the Mac). Steps: `spikes/gate-runner/gate.sh add spike-gate-1`, then `gate.sh start spike-gate-1` and wait until `gate.sh status spike-gate-1` prints `online`. (a) Sleep: note the time, choose Apple menu > Sleep, and from a phone or another computer reload `https://github.com/philfreshman/backyard-test/settings/actions/runners` until the gate shows Offline; note the time. Wake the Mac and time until `gate.sh status spike-gate-1` prints `online` again. (b) Network loss: note the time, turn Wi-Fi off (and unplug any cable), and reload the same page from the phone until the gate shows Offline; note the time. Turn Wi-Fi back on and time until `gate.sh status spike-gate-1` prints `online`. Finish with `gate.sh remove spike-gate-1`. Expected: offline after about 43 s, as after `kill -9`.
   - **Parent death** (`parent-death.sh <name>`, twice). A Node process stands in for the app and is killed with SIGKILL. If Node spawns `Runner.Listener` directly, the listener keeps running (its parent becomes `launchd`, PID 1) and the gate stays online. A process group does not help, because a crash or `kill -9` hits only the app, not its group. If Node spawns `watchdog.sh` with a pipe as its stdin, the listener ended 0.7 s after the kill and GitHub showed the gate offline after 1.3 and 1.4 s. Sending the watchdog SIGTERM or SIGINT, as the app does to stop a gate on purpose, stops the gate too; this was checked with a stand-in listener after review showed that a watchdog without a `trap` dies on SIGTERM and leaves the gate running.
2. **Answered (#8): a job container's runner is ready to connect to GitHub in about 0.2 s, cold or warm, so the container start adds nothing that matters.** Connecting and receiving the job are point 3. Measured on the M3 Pro (12 cores, 36 GB), macOS 27.2.1, OrbStack 2.2.5 (Docker Engine 29.8.2; its Linux VM has 16 GB), with the first job image: actions/runner 2.338.2 (Ubuntu 24.04), Node 26.13.1, bun 1.4.5, Chromium's libraries for Playwright 1.65.1. The image is 674 MB to download (compressed) and 2.04 GB of files once unpacked (`docker image ls` shows 2.72 GB because Docker's containerd image store also keeps the compressed download). The base image alone is 440 MB to download and 1.38 GB unpacked; on top of it the Playwright libraries add 317 MB, Node 234 MB and bun 107 MB. Medians of 5 runs of `spikes/job-image/measure-start.sh backyard-runner:spike 5`, each timing `docker run --rm` from its start:

   | | Cold | Warm |
   |:--|--:|--:|
   | Container started (`echo ready` prints) | 146 ms | 134 ms |
   | Runner's listener started (its first log line) | 193 ms | 159 ms |
   | **Runner ready** (listener has loaded its settings and would now connect to GitHub) | **209 ms** | **175 ms** |

   "Ready" is the listener logging `Is configured`: without a registration it stops there with "Not configured"; with a one-time registration it would connect to GitHub next. Connecting and receiving the job are network time, measured with real jobs in point 3. Cold means the image was just removed and loaded again from a `docker save` copy (as after a pull) and the Docker VM's page cache was dropped; macOS may still hold the VM's disk in its own cache, so the first job after a reboot of the Mac can be slower. Warm means the runs after one unmeasured warm-up. Five unrelated containers were running at the time. Pulling a new image version (674 MB) is the one slow step; the app should pull it ahead of time, not when a job is waiting.
3. fundo's test suite time: container (with and without cache) vs GitHub-hosted.
4. Live logs: where the runner writes the output of a running job, and how the app reads it.
5. `services:` support with Docker access enabled.
6. Exact token permissions the app needs (create one-time runners, read jobs, cancel and re-run, set secrets).
7. Licenses: OrbStack is free for personal use only, Docker Desktop is free for personal use and small companies, Colima is free.
8. Current state of GitHub's announced fee for self-hosted runners in private repos.
9. Whether `node:sqlite` is stable in the Electron version we use (else `better-sqlite3`).

## Roadmap

1. **Repo setup:** bun workspace, tooling (Vite+, fallow, husky, actionlint, zizmor), CI with "All checks passed", branch-name check, Renovate, AGENTS.md.
2. **Spike:** answer "To verify" points 1–5, build the first job image.
3. **`pick-runner` action and job image publishing:** action with tests, first `v1` release, image published to GHCR.
4. **Core and CLI:** add repos, gate runners, polling, container per job, capacity rules, history. Then switch fundo to the action and retire its old `fundo-mac` runner (the old runner keeps working until then, because the action only sees Backyard's gates).
5. **Electron app:** main window with jobs, live logs, history, repos and settings; drain on quit, keep awake.
6. **Menu bar icon (optional):** status summary and quick actions.
7. **Later:** items from "Future considerations".
