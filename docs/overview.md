# Backyard — project overview

Status (2026-12-09): the `pick-runner` action is built, with its first release (`v1.0.0`) still to come, and both images are published. The app is being built (milestone 4): its adapters and the job loop are done, and the desktop app runs core without a window: it polls GitHub, runs each waiting job in a fresh container and starts and stops the gates, and it serves the control socket the CLI will use. The CLI is next.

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
    runner/             # Dockerfile and smoke test for the job container image
    dind-rootless/      # Dockerfile and smoke test for the rootless Docker-in-Docker image
  scripts/
    release/            # shell scripts release.yml runs, with their tests
    images/             # shell scripts the image workflows run, with their tests
    app-check/          # `bun run app:check`: runs the desktop app from source and checks it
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

1. The event is trusted: a push, or a pull request from a branch of the same repo. Fork pull requests always go to GitHub, so strangers can never run code on my Mac.
2. The repo's **gate** is online (see below).

Otherwise the jobs run on `ubuntu-latest`. Checking runner status needs a token with "Administration: read" (`RUNNER_STATUS_TOKEN` secret, as in fundo; see "GitHub access"). Without the secret, or once the token has expired, the jobs go to GitHub.

Repos point to a version tag (`@v1`), not `main`, so a change in Backyard cannot break every repo at once.

### Gate runners: the "Mac accepts work" signal

Each repo has one **gate**: a GitHub runner program on the Mac registered with only the label `backyard-gate` (no default labels). Normally no job targets that label, and a stub worker makes sure a gate can never run one (see below). Its only purpose is its status, which GitHub tracks:

- **Online** = the Mac accepts work for this repo.
- **Offline** = send it to GitHub.

All gates share one copy of GitHub's runner program (macOS arm64, the same version as the job image's runner), which the app downloads, checks against the SHA-256 in the release notes, and updates (see below). Each gate has its own folder for its registration (`.runner`, `.credentials`) and logs (`_diag`). The runner takes that folder from where its own program lives and resolves symlinks first, so a gate folder cannot simply link to the shared `bin/`. Instead the gate's `bin/` is a folder of **hard links** to the shared install's files: it costs about 44 KB of disk per gate instead of 86 MB, and needs no copy of `externals/` (Node for actions, 353 MB), because a gate never runs a step. The app registers each gate under the name `backyard-gate` with `--no-default-labels --labels backyard-gate --disableupdate --replace`, and gives the runner the registration token in its environment (`ACTIONS_RUNNER_INPUT_TOKEN`, which the runner reads like the `--token` argument), never in its arguments, which every user of the Mac can read with `ps`. It starts the gate's `bin/Runner.Listener run` directly, without the `run.sh` wrapper, and counts the gate online once the listener prints "Listening for Jobs". So the app does what `run.sh` would: when the listener exits with code 2 (a retryable error, for example a network problem at start) it starts it again after 5 s, and any other exit it did not ask for shows as a gate error in the event log and on the Repos screen.

**A gate cannot run a job.** No job asks for `backyard-gate`, but a workflow could: a job with `runs-on: backyard-gate` would run directly on macOS, outside any container. So in each gate folder, `bin/Runner.Worker` (the program that runs a job) is replaced by a three-line script that prints "A Backyard gate never runs jobs." and exits with an error. A job that reaches a gate then fails within a second without running a step, that message is its error, and the gate goes back to idle. (Leaving `Runner.Worker` out instead is worse: the gate hangs as "busy" for good.)

**Updating the runner.** Gates are registered with `--disableupdate`, and that is part of their security. A runner that updates itself does it inside its own folder: it replaces the gate's `bin/` with a full new copy, real `Runner.Worker` included, which would quietly remove the stub. So the app updates the gates itself. It unpacks the new version into `runner/<new version>/`, then for each gate builds `bin/` again from it (new hard links plus the stub) and restarts the gate. Only after that does it delete the old `runner/<version>/`; its disk space is freed only once no hard link points to the old files. GitHub expects a runner with automatic updates turned off to be updated within 30 days of each new release. If that is missed, the gate is expected to stop working (not tested; `run.sh` has its own exit code, 7, for a deprecated runner version) and every job silently goes to GitHub, so the app warns well before the deadline. The app follows the job image's runner version, which Renovate keeps current, but the app is built from source, so a Renovate bump reaches the Mac only when I rebuild the app.

The gates run as child processes of the Backyard app and stop when the app stops, also when it crashes. A plain child process outlives its parent on macOS, so each gate runs under a small **watchdog**: the app starts it with a pipe as its standard input and never writes to it. When the app ends, also through a crash or `kill -9`, macOS closes the pipe, and the watchdog stops the gate with SIGTERM (not SIGINT, which a program started in the background by a script ignores). A clean stop ends the runner's session, so GitHub shows the gate offline within about a second. The app stops a gate on purpose (at the capacity limit, when Docker stops, on quit, and while I pause Backyard or the repo) the same way: it closes the gate's pipe or sends the watchdog SIGTERM, which the watchdog passes on to the gate. The watchdog is a small Node script that the app runs with Electron's own Node (`ELECTRON_RUN_AS_NODE=1`, the script passed with `node -e`, so it needs no file of its own), not the spike's bash script. That needs Electron's `RunAsNode` fuse, which is on by default, so the app's build must leave it on (see "Build and install"). It sends the gate SIGKILL when it has not ended 10 s after the SIGTERM, passes the gate's exit code on, and passes its output on to the app itself, so a gate never writes to a pipe whose reader is gone. An automated test kills a stand-in app with SIGKILL and checks that its stand-in gate got SIGTERM. On start, before it installs the runner version, the app also stops any gate process left over from an earlier run: it reads the gate's PID file and signals that process only if it really is `<gate folder>/bin/Runner.Listener`, because after a reboot the PID may belong to another program. The app also takes the gates offline when Docker is not running. GitHub marks a runner offline by itself when it stops checking in: about 43 s after the gate's process is killed without a clean stop. So if the Mac crashes (and, still to be confirmed in #76, sleeps or loses its network), the gates go offline and new jobs fall back to GitHub automatically; jobs whose pick job ran in those seconds wait for the Mac. A gate restarted after such an end needs about 2 more minutes to come back online, because GitHub still holds its old session.

The gates adapter lives in `packages/core/src/adapters/gates/`: the interface the app uses (`gates.ts`: install the runner version, add, start, stop and remove a repo's gate, stop leftover gates, and an event for each change of a gate's state: starting, online, offline or error) with a fake in memory for the tests of the code that uses it, and its implementation `RunnerGates` (`runner-gates.ts`). That is built on three things passed in, each with a fake for its own tests: the process runner (`processes.ts`; `NodeProcesses` with the watchdog), the files in the data folder (`files.ts`; `NodeFiles`) and the runner's releases (`releases.ts`; `GitHubReleases`), plus the GitHub adapter for the tokens. The runner version is `RUNNER_VERSION`, read from the job image's pinned tag, so moving that pin also moves the gates. A gate folder's name is the repo's in lower case, and a name that is not `owner/name` is refused, so it cannot point outside `gates/`. The calls for one repo run one after the other, in the order the app made them, so a stop made while the gate is starting (or a start made while it is stopping) is never lost.

From the milestone 2 spike (#9): an idle gate uses about 77 MB and almost no CPU; one runner install serves every gate through hard links; a gate never takes a job, and with a stub worker cannot run one; GitHub shows a killed gate offline after about 43 s, a cleanly stopped one after about 1 s; a gate outlives a killed parent unless a watchdog stops it. Not measured yet: the offline time after Mac sleep and network loss, tracked in #76. Measurements, scripts and the steps: [spikes.md, point 1](spikes.md#point-1-gate-runners-9).

### One fresh container per job

Jobs routed to the Mac target the label `backyard`. At first, no runner exists for them, so they wait in GitHub's own queue. The app then:

1. **Asks GitHub every few seconds** whether jobs a Backyard runner can take are waiting in any of my repos. GitHub has no endpoint that lists waiting jobs across repos, so it asks per repo: the repo's workflow runs with status `queued` and with status `in_progress` (a run is `queued` while none of its jobs runs, also after its pick job has finished, and `in_progress` once one runs, while others may still wait for a free slot), then the jobs of each of those runs, which carry their `status` and `labels`. A job waits for Backyard when it is `queued` and a one-time runner can take it: every label it asks for is one of the runner's labels. GitHub compares labels without case, and GitHub's docs show a `generate-jitconfig` answer whose runner has the label `self-hosted` next to the custom ones, so a job on `Backyard`, `self-hosted` or `[self-hosted, backyard]` waits for Backyard too (the spike did not record a real answer's labels; see "Known limitations" for how the app handles others). The same answers give the `in_progress` jobs and the runner that took each. Every request is conditional (the last answer's ETag goes out as `If-None-Match`): when nothing changed, GitHub answers 304 "not modified", which does not count against the API limit (tested). The ETag depends on the request headers too, so every request sends the same ones.
2. **Checks that every waiting job of the repo is trusted** before it starts any runner for that repo. The pick job's rule is not enough here: a fork pull request runs the workflow file from the pull request, so it can write `runs-on: backyard` (or `Backyard`, or `self-hosted`) itself and never call `pick-runner`, and a one-time runner takes any matching job of its repo, not only the one it was started for. So the app looks at the run of every queued job in the repo that a Backyard runner can take: its `event` and whether its `head_repository.full_name` is the repo itself. While any of them is untrusted (the same rule as `pick-runner`), the app starts no runner for that repo and cancels that run; the history shows why. A runner of the app that took an untrusted job before a poll showed it queued is stopped at once, and that run is cancelled too (see "Known limitations").
3. When a slot is free, it asks GitHub for a **one-time (JIT) runner** registration for that repo (`POST /repos/{owner}/{repo}/actions/runners/generate-jitconfig` with the label `backyard`).
4. It starts a **fresh Docker container** from the job image, with that registration in the environment variable `ACTIONS_RUNNER_INPUT_JITCONFIG`. The runner reads it, removes it from its environment and masks it in its log, so the job cannot see it (tested). A fresh folder of the Mac is mounted at the runner's `_diag` folder, where the runner writes the job's log (see "Where the data comes from"). For a repo with Docker access, the app first creates the job's volumes and starts its Docker-in-Docker container, and starts the job container only once that Docker answers (see "Docker"); if it does not, the app deletes what it created and the registration, and the job waits for the next round.
5. The runner takes one job, runs it, and exits about half a second later; GitHub deletes the registration by itself. The app deletes the container and its `_diag` folder, and for a repo with Docker access the Docker-in-Docker container and the job's volumes. It deletes the volumes by name, because deleting a container with its volumes removes only volumes without a name.

A one-time runner takes any waiting job of its repo whose labels match, not necessarily the job that made the app start it. The app therefore counts waiting jobs and runners per repo instead of pairing them.

A runner whose job goes away before it connects (cancelled, drained on quit, or taken by another runner of the same repo) keeps waiting for a job that never comes, and its container never exits (how long the runner would wait was not tested). So in every round, when a repo has more started runners without a job than queued `backyard` jobs, the app stops the extra containers, with their Docker-in-Docker containers and volumes, and deletes their registrations, which GitHub keeps for a runner that never took a job. It gives each runner a short grace period first (the spike uses 60 s), because a job just handed to a runner leaves the `queued` list a moment before the runner shows it. Runners waiting for a job count against the capacity limit like running ones.

A crash or a hard shutdown can leave containers and volumes behind. On start, before it prepares the images or starts any job, the app deletes every job container that is no longer running, every Docker-in-Docker container, helper container and per-job volume whose job container is not running (found by the `backyard.role` and `backyard.job` labels the app sets), and a helper left from filling the externals volume, like the leftover `_diag` folders (see "Storage"). The cache volumes and the externals volume carry no job label and stay.

Waiting jobs start oldest first, across all repos. Of two jobs queued at the same time, the one with the lower job id starts first. Jobs of a paused repo are skipped until the repo is resumed.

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

From the milestone 2 spike (#10): the core loop works: a job on `runs-on: backyard` ran green in a fresh container with a one-time runner, and the container and the registration were gone afterwards. A job waits about 14 s on the Mac before it starts (2–5 s on GitHub). Measurements, scripts and runs: [spikes.md, point 3](spikes.md#point-3-the-core-loop-and-job-times-10).

From the milestone 2 spike (#8): a job container's runner is ready to connect to GitHub in about 0.2 s, cold or warm, so the container start adds nothing that matters. Measurements, scripts and runs: [spikes.md, point 2](spikes.md#point-2-job-container-start-8).

### The job loop

Core runs the steps above as rounds of its job loop (`packages/core/src/app/job-loop.ts`): a round every 2 s (setting), five times slower while less than a fifth of the API budget is left, not before the budget's reset once it is used up, and not before the time GitHub asked to wait after refusing a request. Rounds never overlap. Each round:

1. **Asks whether Docker answers.** On its first answer after the app started, it removes the leftovers of an earlier run, keeps the job containers that still run and follows their jobs as its own, and only then prepares the images. While Docker does not answer, every gate is offline and no job starts. A runner waiting for its container to exit asks again once Docker answers, and its job then ends as usual.
2. **Polls every repo at once.** A repo whose poll fails keeps its last answer for the capacity count, but no runner starts there; the error is reported once until it changes.
3. **Notes which job each runner took**, from the runner name of the running jobs.
4. **Cancels untrusted runs** and writes each of their queued jobs to the history once (on GitHub, fork PR, cancelled). A re-run of such a run has new jobs and is cancelled again. In a repo with an untrusted queued job it also stops, without a grace period, every runner that has not taken a job, before it can take that one; a runner still starting there is stopped as soon as its container runs. A runner that took an untrusted job between two polls is stopped at once, its run cancelled and the event reported; its job's history row says it ran on the Mac and was cancelled.
5. **Stops the extra runners** after their 60 s grace.
6. **Starts a runner per job the queue rule picks**, in repos whose poll worked.
7. **Brings each gate online or offline** as the capacity rules say, and again whenever a container starts or a job ends. A gate that failed to start or crashed is tried again after a minute.
8. **Housekeeping:** every 10 s it stops a job whose folder has grown over its limit (setting, 1 GB); it tries again to remove a container whose removal failed; once an hour it deletes the logs older than the setting and the history forgets them.

Each runner then follows its job in the background. It copies the job's page into `logs/<container name>.log` (capped by a setting, 100 MB), with the page named by the "Job ID" line of the runner's trace, waits for the container to exit, removes it with its folder, frees its slot, and writes the history row. The result, start and end come from GitHub's job, asked again for up to about 10 s until GitHub shows it completed; when GitHub gives no answer about a job the poll showed with the runner, the job gets no history row and the app reports it. The wait counts from when the app first saw the job queued, because GitHub's `created_at` of a job that needs another one is the start of its run. Which job a runner ran comes from the poll that showed the job with the runner's name, or, for a job that ended between two polls, from GitHub's details of the jobs of its repo seen since the poll that led to the runner's start (at most 10). A runner that took no job has its registration deleted and gets no history row. A start that fails deletes what it made, the registration and the folder, and the job waits for the next round.

When the app quits, the loop ends after the round in flight. A runner start in flight finishes its step and then undoes itself, the log copies are closed and the gates stop. Job containers that run stay: the next start adopts them, and their log copy starts again from the job's page, which the runner keeps until the job ends.

Tried at the Mac (#26): three jobs of one run of `philfreshman/backyard-test`, with at most 2 jobs at a time, ran in two containers while the third waited in GitHub's queue with the gate offline; when the two ended, the gate came back online and the third ran in a third container. All three logs and history rows were written, and no container or registration was left after the quit (the repo's cache volume and the runner's externals volume stay, as they should).

### Docker

- The app talks to the Docker API (with the `dockerode` library), so it works with any Docker-compatible tool on the Mac: OrbStack (installed today), Docker Desktop or Colima. OrbStack is free for personal use only; Colima is free for any use (see below).
  - From the milestone 2 spike (#13): all three are fine for Backyard as long as it runs only repos I work on in my free time. OrbStack is free for personal use; "freelance, business, and commercial use" needs a license at 8 USD per user per month ([OrbStack FAQ](https://docs.orbstack.dev/faq)). Docker Desktop is free for personal use, education, non-commercial open source and companies with fewer than 250 employees and less than 10 million USD a year in revenue ([Docker Desktop license](https://docs.docker.com/subscription/desktop-license/)). Colima is MIT-licensed and free for any use ([abiosoft/colima](https://github.com/abiosoft/colima)). All read 2026-12-06. So OrbStack stays. What counts is the work a job does, not whether its repo is mine or private: a free-time project is personal use, a website I am paid to build is freelance work, even in my own repo, and anything for my employer is business use. The day Backyard runs such a repo, OrbStack needs a license, or the Mac switches to Colima (Docker Desktop is also free if the client or employer is small enough). Backyard only talks to the Docker API, so a switch costs a re-test of Docker access and of the mounted `_diag` folder's owner, both tested with OrbStack only.
- The Docker adapter lives in `packages/core/src/adapters/docker/`: the container-engine interface the app uses (`engine.ts`: is Docker reachable, prepare the images, start a job, wait for its exit, read its output, stop and remove it, list jobs and remove leftovers) with a fake in memory for the tests of the code that uses it; its implementation `DockerEngine` (`docker.ts`), which holds the container settings below and the pinned image tags; and the few Docker calls it makes (`docker-api.ts`), done with dockerode in `dockerode.ts` and by a fake Docker in its unit tests. The runner's registration goes to Docker only in the body of the create request, never in a URL. Every container and volume the app makes carries a `backyard.role` label, and those of a job also `backyard.job` with the job container's name. `prepare` pulls a missing image and fills the externals volume of the job image (one per image tag, so an update gets a fresh one, and the old one is deleted once no job uses it).
- On macOS, all containers run inside one Linux VM that the Docker tool manages. Containers are separated from each other and from my Mac, but less strongly than separate VMs. This is fine because only trusted events reach the Mac.
- **Docker access** (a per-repo setting, off by default; see "Security"). A job that uses `services:`, `container:`, a Docker action or the `docker` command needs a Docker to talk to. A one-time runner takes any job of its repo, and the jobs list does not show which jobs use Docker, so **every job of a repo with Docker access gets its own rootless Docker-in-Docker container** (Docker's `docker:<version>-dind-rootless` image, changed so that its Docker runs as uid 1001, the job image's `runner` user), started just before the job container and deleted with it (see "One fresh container per job"). Jobs of that repo that do not use Docker pay its start too and run next to a privileged container. Tested in the milestone 2 spike (#12):
  - `services:` and `container:` jobs work on the Mac, but not with the Mac's Docker socket alone. With only the socket mounted, Docker itself works (the service starts and turns healthy) and all three test jobs fail: the steps cannot reach the service on `localhost`, and `container:` jobs find their work folder and the runner's Node empty, because the runner hands Docker paths that exist only in its own container. A rootless Docker-in-Docker container per job, which the job container shares its network and work folder with, ran all three green and leaves nothing on the Mac. With the Mac's socket, a job is in effect my Mac user; with rootless Docker-in-Docker it sees only its own Docker and could not reach the Docker VM or my files. The job image needs no change. Measurements, scripts and runs: [spikes.md, point 5](spikes.md#point-5-docker-access-12).
  - The job container joins the dind container's network (`--network container:<dind>`), the way a pod's containers share one. A service's published port is then on `localhost`, as on GitHub's runners, and two jobs can publish the same port.
  - The dind container puts its Docker socket, and nothing else, into a small volume that the job container mounts too; `DOCKER_HOST` points the job there. Rootless Docker's runtime folder (the control socket of rootlesskit, which runs Docker as an unprivileged user, and containerd's state) stays in a folder of the dind container that the job cannot see.
  - The runner hands Docker its own paths (`/home/runner/_work`, `/home/runner/externals`), which Docker looks up on its own side. So a fresh volume per job is the work folder at `/home/runner/_work` in both containers, and a volume with the runner's `externals` (the Node it runs JavaScript actions with), filled once per job image, is mounted read-only at `/home/runner/externals` in the dind container.
  - Docker runs as the runner's uid so that it can create the folders the runner asks it to mount in the shared work folder; with uid 1000, the image's own, every `container:` job fails at "Initialize containers". Files a `container:` job writes as its root then belong to `runner`.
  - The images a job pulls live in a volume of the dind container and go with it; nothing stays on the Mac. The app needs this second image, `ghcr.io/philfreshman/backyard-dind-rootless`: built from `images/dind-rootless/` for `linux/arm64` and published by the same workflows as the job image (see "The job image"), with tags like `29.10.1-1`, the Docker version then the build number (see "Versions and releases"). It also creates `/home/runner/.cache/tool-cache` for its user, because the runner mounts its tool cache into `container:` jobs and Docker cannot create that folder under `/home`. Its `smoke-test.sh` starts it with `--privileged` and checks that its Docker answers on a socket in a shared volume within 15 s, runs as uid 1001, and that a port a container in it publishes is reachable on `localhost` from a second container in its network, as the job container does. On an Ubuntu 24.04 host, such as GitHub's runners, it needs `kernel.apparmor_restrict_unprivileged_userns=0`: Ubuntu gives an unprivileged process outside an AppArmor profile, such as rootless Docker in a privileged container, no privileges in a user namespace it creates, and rootlesskit fails with "fork/exec /proc/self/exe: operation not permitted" (seen in CI). `build-image.yml` sets it on the runner before the smoke test. OrbStack's VM has no such rule.
  - Not tried: mounting the repo's cache volume into the dind container too, so that `container:` jobs get the tool cache at `/__t`. It would change the Security rule that the cache volume is mounted in the job container only, because every container the job starts could then write into it.

### The job image

- Based on GitHub's official runner image (`ghcr.io/actions/actions-runner`; arm64, the Mac's platform), with bun, Node and Playwright's Linux dependencies pre-installed, so jobs do not download them every time.
- Node and bun come from their official releases, checked against each release's SHA-256 list. Playwright's Linux dependencies are only Chromium's (what fundo uses); the browser itself is not in the image but downloaded into the cache volume. A job that needs Firefox or WebKit installs their libraries itself with `sudo`.
- The Dockerfile picks the Node and bun downloads by architecture, so the same file would build for x64 too. It is published for arm64 only, so the Docker integration tests run on GitHub's arm64 runner (see "Testing").
- The docker CLI (29.9.2) with buildx, and the `docker` group for `runner`, come from GitHub's runner image. That is all a job with Docker access needs from the image (see "Docker"); it has no `docker compose` (see "Known limitations").
- Built from `images/runner/` by Backyard's CI for `linux/arm64` only, the Mac's platform, on GitHub's arm64 runner so nothing is emulated, and published as a public image, `ghcr.io/philfreshman/backyard-runner`, with the tags described in "Versions and releases". A pull request that changes the image, the image scripts or the build workflow builds it and runs `images/runner/smoke-test.sh`: bun, Node and the runner start, at the versions the Dockerfile pins, as the `runner` user. After the merge, `.github/workflows/publish-images.yml` builds it again, runs the same check and pushes it. The app pulls a pinned version; Renovate proposes updates of the base image and the tools the Dockerfile pins.
- **Nothing a job needs should come from GitHub's download servers.** From the Mac they deliver 0.4–0.7 MB/s (other servers: 4–36 MB/s), so a fresh container that downloads bun, Node and the job's actions takes minutes before the first test (#10, the times are below). So:
  - `~/.bun/bin/bun` links to the image's bun: `oven-sh/setup-bun` uses an existing `~/.bun/bin/bun` of the asked version and downloads nothing.
  - The image keeps apt's package lists (58 MB), so the `apt-get update` in `playwright install --with-deps` takes about a second instead of 5–39 s on the Mac (4–11 s on GitHub's runners).
  - One **cache volume per repo**, mounted at `~/.cache` in that repo's containers, keeps what its jobs download: bun's package cache, Playwright's browsers and the runner's tool cache (`RUNNER_TOOL_CACHE`, where `actions/setup-node` and similar actions keep their downloads). The image points each of them there, so the app only mounts the volume. Per repo, because later jobs run what earlier ones left there (see "Security").
  - **Action archives** are shared by all repos, in one folder mounted read-only at `~/.cache/actions` in every container. The runner looks for each action in `ACTIONS_RUNNER_ACTION_ARCHIVE_CACHE` (`<owner>_<repo>/<commit SHA>.tar.gz`) before downloading it, and uses a file found there without any check, but never writes there. Only the app writes it: after a job it reads the actions and their SHAs from the job log ("Download action repository …"), downloads the ones it lacks once, and writes each to a temporary name and then renames it, so a job never sees half a file.
  - The spike measured all of this with one volume for everything (`spikes/jit-runner/`); the per-repo split and the read-only mount are not tested yet.
  - From the milestone 2 spike (#10): fundo's tests are faster on the Mac only when a job downloads nothing from GitHub: 35 s on the Mac with the image and cache volume as now designed, against 59 s on `ubuntu-latest` and 66 s on `ubuntu-24.04-arm`. That is faster than fundo's current GitHub setup, not than GitHub at its best: fundo's workflow, run unchanged, caches nothing on GitHub's runners, while the Mac had warm caches. diffpack's end-to-end job, which caches bun's packages on GitHub too, is the fairer comparison: 363 s on the Mac against 414 s on `ubuntu-latest` from queued to done, its tests alone 271 s against 383 s. With only bun's and Playwright's caches, as first planned, it took 6 minutes, and 9 minutes without any cache, because bun, Node and actions come from GitHub's download servers, which are slow from the Mac. Measurements, scripts and runs: [spikes.md, point 3](spikes.md#point-3-the-core-loop-and-job-times-10).

## Backyard app

### Structure

- **core** (package): the logic. It runs inside Electron, which uses Node, so core uses **Node APIs only** (no `Bun.*`). Bun stays the package manager and script runner.
- **desktop** (Electron app): a standard desktop app with a Dock icon and a main window (React). The core runs in Electron's main process, so closing the window keeps Backyard running. It can start at login (setting). Until the window comes (milestone 5), it has only the Dock icon and an app menu with "Quit", and writes core's events (a gate starting, online, offline or failing, Docker ready or gone, a container started, a job finished, a stored file it could not read, an error) to the console. Only one runs per data folder: a second start says Backyard is already running and exits. Core runs the job loop (see "The job loop"), so a run from source runs the jobs of every repo in its data folder's `repos.json` on the Mac: runs from source use a scratch data folder that lists only repos whose jobs may run on the Mac, such as the private test repo. `bun run app:check` runs it on a scratch folder that lists no repo, to check the running app (see "Build and install"). If core cannot start (the runner cannot be installed, the history is from a newer Backyard), the app logs why and keeps running with its gates offline, so every job goes to GitHub, and it can still be quit normally. It serves the control socket (see "The control socket") from just before core starts until it quits, so the CLI can also see that core is still starting or why it could not; if the socket cannot start, the app logs why and runs without it. The main process's logic (`apps/desktop/src/main/host.ts`) takes Electron's `app` and core passed in, so it is tested without Electron.
- **cli**: for example `backyard add-repo owner/name`, `backyard status`, `backyard pause`. It talks to the running app over the control socket and replaces fundo's `setup-ci-runner.sh`. It is a thin client, so it can be compiled into a single file with `bun build --compile`.

The window talks to the core through Electron's built-in messaging (IPC), the CLI through the socket. Both use the same messages, defined once as Zod schemas in core (`packages/core/src/rules/messages.ts`), and the same handlers, one per message (`packages/core/src/app/control/handlers.ts`), which know nothing of the transport.

"App running" means "Backyard available". If the app is not running, all gates are offline and everything runs on GitHub.

### The control socket

The running app answers the CLI on a Unix socket, `backyard.sock` in its data folder (`packages/core/src/app/control/socket-server.ts`). The CLI finds it the way the app finds the data folder: `BACKYARD_DATA_FOLDER` when set, else `~/Library/Application Support/backyard/backyard.sock`. When the socket is missing or nobody answers on it, the app is not running.

- **Only my user can reach it.** Before it listens, the app makes the data folder if it is missing, checks that it is a real folder (not a link) owned by my user, and sets it to mode 0700, also when the socket then cannot start; then it sets the socket to 0600. No other user can reach the socket at any moment, because the folder is closed before the socket exists. Every process of my user can, as it can run the CLI: the socket gives the control the CLI has, never a token.
- **At most 103 bytes of path.** macOS keeps a socket's path in 104 bytes, the last for the closing zero. The app refuses a longer path (a deep `BACKYARD_DATA_FOLDER`) with an error that names its length, rather than Node's bare `EINVAL`.
- **A crash leaves the file behind.** On start, a socket file that nobody answers on within 1 s is removed and served anew. A socket another app answers on is left alone, and so is a file that is not a socket: the app logs why and runs without the socket. Quitting removes the file.
- **One message per connection.** A client sends one message as a line of JSON (a newline, or closing its side, ends it) and gets one line back: `{"ok":true,"result":…}` or `{"ok":false,"error":{"code":…,"message":…}}`; then the app closes the connection. After `subscribe`, a line `{"event":…}` follows for every event of core, until either side closes; a client that ended `subscribe` by closing its side gets the answer, and the stream ends at once.
- **Limits.** A message is at most 64 KB; a longer one is answered `too-large` and the rest is not read. A client has 10 s in all to send its message, however slowly it trickles in, and 10 s to read its answer; the time core needs for a change does not count. An event stream that falls more than 1 MB behind, because its client does not read, is cut off, so a stuck client cannot make the app hold every event. At most 32 clients are served at once. On quit the app closes the socket before it stops core, so no change comes in while core stops: a client that has not sent its message yet is answered `not-running`, the others get their answer, and every connection is cut off after 2 s, within the 30 s the quit may take.

| Message | Fields | Answers |
|---|---|---|
| `status` | | Core's state (`starting`, `running`, `failed` with why, `stopping`), whether Backyard is paused, whether Docker is ready, how many jobs run and wait, the settings, and each repo with its gate's state. While `starting`, the settings are the defaults and the repo list is empty until core has read its files |
| `list-jobs` | | The job containers that run, with their repo, since when and their job once it has one, and the waiting jobs in the order they will start: the same jobs `status` counts, so without those of paused repos and those a runner was just started for |
| `add-repo` | `repo` (`owner/name`), `dockerAccess` (default false) | The repo. Sets its `RUNNER_STATUS_TOKEN` secret, registers its gate and adds it to `repos.json`; needs the `RUNNER_STATUS_TOKEN` value set first |
| `remove-repo` | `repo` | `null`. Stops its runners that have no job, removes its gate and its registration, and drops it from `repos.json`; its running jobs finish |
| `pause`, `resume` | `repo` (optional) | `null`. With a repo: that repo, kept in `repos.json`. Without: Backyard as a whole, in memory only (open, #76): no new runner starts and every gate goes offline; running jobs finish, and so does a runner started a moment before for a waiting job, which still takes it |
| `set-settings` | `settings`: any of the groups `capacity`, `github`, `logs`, each with any of its fields | Every setting, after the change. The others keep their values |
| `set-token` | `name` (`app` or `runnerStatus`), `token` | The repos whose `RUNNER_STATUS_TOKEN` could not be set, and why. Keeps the token; a new `RUNNER_STATUS_TOKEN` value goes into every repo at once |
| `subscribe` | | `null`, then core's events: a gate's state, Docker ready or gone, a container started, a job finished with its history row, a stored file moved aside, an error |

A message has exactly these fields; a misspelt one is refused. A repo's name matches in any case, as on GitHub: `add-repo Me/App` is refused when `me/app` is served, and `pause ME/APP` pauses it. No answer and no event holds a token: `set-token` answers only the repos where it failed, and an error answer never repeats the message, so a token sent in a broken message does not come back.

| Error code | When |
|---|---|
| `bad-json` | The line is not JSON |
| `too-large` | The message is longer than 64 KB |
| `unknown-message` | The message has no `type`, or one not in the table above; the answer lists the known ones |
| `invalid-message` | A field is missing, wrong or unknown; the answer names each, without its value |
| `timeout` | No whole message came within 10 s |
| `not-running` | A change while core is still starting, could not start, or is stopping; `status` and `list-jobs` always answer |
| `unknown-repo` | The repo is not one Backyard serves |
| `repo-exists` | `add-repo` for a repo Backyard serves already |
| `no-runner-status-token` | `add-repo` before the `RUNNER_STATUS_TOKEN` value is set |
| `invalid-settings` | The settings would not fit together, such as max total jobs below max parallel jobs |
| `failed` | GitHub, Docker, a gate or a file refused; the message says which. Nothing is half done: a repo whose gate could not be registered is not added (its secret stays set), and one whose gate could not be removed, or whose removal could not be saved in `repos.json`, stays, with its gate |

Core makes the changes one after the other, in the order they came, and a quit waits for the change in flight.

### Zones inside core

Three zones, like diffpack's `routes → components → lib`, enforced with fallow boundaries:

| Zone | Contains | May import |
|---|---|---|
| rules | Pure logic: capacity, queue order, when gates go on and off, which jobs a runner can take | nothing outside rules |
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

- electron-vite builds the main process, preload and window; electron-builder makes `Backyard.app`. The app needs no native module: SQLite comes with Electron's Node as `node:sqlite`. The build leaves Electron's `RunAsNode` fuse on (the default), because the gates' watchdogs run with the app's own executable as Node (see "Gate runners").
- `bun run app:dev` runs the app from source: electron-vite bundles the main process, core included, and starts Electron. It downloads Electron's binary on first use, checked against the checksums in the `electron` package. `BACKYARD_DATA_FOLDER`, an absolute path, points it at another data folder, so a run from source can keep its repos and gates apart from the installed app's; a relative path is refused, because the script runs in `apps/desktop` and the folder would land inside the repo. Electron is pinned like every dependency: 45.4.1 so far, with Node 24.22.3, where `node:sqlite` is a release candidate as in the 45.6.1 the spike tested (see "Storage").
- `bun run app:check` checks a run from source without any repo (`scripts/app-check/`): it starts `bun run app:dev` on a fresh scratch data folder in `/tmp` (so the socket's path stays short) whose `repos.json` lists no repo, waits until the control socket answers and core is running, sends `status`, `list-jobs`, `pause` and `resume`, checks the socket's and the folder's modes, quits the app with SIGTERM, and checks that the socket file is gone, that "Backyard has stopped." was logged and that no process of the run is left. It ends what is still running on every path, Ctrl+C included, and every wait has a time limit. `--keep` keeps the folder and `--data-folder <path>` reuses a kept one, where core starts in a second instead of downloading the runner again. When the shell runs another Node major than `.nvmrc`, it starts the app with nvm's newest install of that major first on `PATH`, as the pre-commit hook does, and stops before the start when nvm has none. It talks to the socket through one small interface, so the CLI (#28) can take its place. On a fresh folder the runner's download can outlast the 30 s a quit waits (see "Quitting, sleep and draining"), so a Ctrl+C then takes about 30 s, and the app logs that it did not stop in time.
- `bun run app:install` builds the app and copies it to /Applications.
- No Apple signing or notarization (built and used on my own Mac only), no auto-update, no published app releases. The app shows the commit it was built from.

### Capacity settings

| Setting | Default | Meaning |
|---|---|---|
| Max parallel jobs | 3 | At most this many job containers run at once |
| When full | Offline | What happens when all slots are busy: Offline or Queue |
| Max total jobs (Queue mode only) | 6 | Running + waiting. Here: 3 running, 3 waiting |

Rule: the Mac accepts new work while `running + waiting < limit`. The limit is "max parallel jobs" in Offline mode and "max total jobs" in Queue mode. When the limit is reached, the app takes all gates offline. When a job finishes, the gates come back online.

In Queue mode, max total jobs must be at least max parallel jobs. A new container may start while fewer than max parallel jobs run, in either mode.

Running counts every job container, a runner that has not taken its job yet included. Waiting counts the queued jobs no runner was started for: a job stays queued on GitHub for a few seconds after its runner starts, and is not counted twice. The waiting jobs of a paused repo do not count, so one paused repo cannot keep the Mac offline for the others. When it is resumed, its jobs count again, and the gates stay offline until the Mac is back under the limit.

### Quitting, sleep and draining

- **Gates on quit.** Quitting (the menu, the Dock, Ctrl+C or SIGTERM) holds the app back until every gate it started has stopped cleanly, so GitHub shows them offline within about a second; then it quits. Job containers that run stay, and the next start adopts them (see "The job loop"). A quit during the start first lets the step in flight end (a gate's registration, the runner's download), so no step is cut off half done, and starts nothing more. A gate that does not stop is logged, and its watchdog still stops it when the app ends. The app waits at most 30 s, then quits anyway and leaves the rest to the watchdogs. Not tried yet: whether holding the quit back makes macOS cancel a logout or shutdown (#76).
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
- **Settings:** capacity (max parallel jobs, Offline/Queue, max total jobs), app (start at login, menu bar icon, keep awake, drain on quit), GitHub (token, how often to check), Docker (engine, job image, Docker-in-Docker image, cache volume), logs (how many days job logs are kept, 30 by default).

### Menu bar icon (optional)

Off by default; turned on in Settings. It is a small summary, not the main UI: an icon that shows the state (idle, number of running jobs, paused, offline or error), and a menu with running and waiting jobs plus "open backyard", "pause" and "quit (drains queue)". Settings choose what the icon shows (icon only, running count, or running/waiting).

### Where the data comes from

- **The job's log** from the runner's own log files. Each job container gets a fresh folder of the Mac mounted at the runner's `_diag` folder, and nothing extra runs in the container. The runner writes each step's output to `_diag/pages/` and every line again to one page for the whole job, then deletes each page about half a second after its step or the job ends, once it is uploaded to GitHub. So the app opens each page as soon as it appears (an open file can still be read after it is deleted): the step pages feed the live log in the job detail, each closed once the next step's page appears, and the job's page stays open until the job ends and is copied into the job's log file as it grows. The runner writes these files in 4 KB pieces and the rest when the step ends, so a step that prints a line now and then shows its lines only when its step ends (see "Known limitations"). Everything in the folder is written by the job and handled as untrusted (see "Security").
- **The current step and the job's result** from the container's output (`docker logs`, through the Docker API): the job image prints the runner's own trace there, which names each step as it starts ("Processing step: DisplayName='…'"), each step's result and the job's result, and holds the job message with each step's id (the id in its page's file name) and name. It holds none of the steps' output.
- **The GitHub API** for which job a runner took (the job's `runner_name` is the container's runner name, in the jobs list the app already polls), its run, workflow, branch and numeric job id, run links and final results, and the job's log after the job if the copy failed.

From the milestone 2 spike (#11): the runner writes a running job's output to `_diag/pages/`, one file per step and one for the whole job, 4 KB at a time and the rest when the step or the job ends, and deletes each file about half a second after that. A Mac folder mounted at `_diag` makes them readable from the Mac with nothing extra in the container and no change to the image; a script that opens each file as it appears and keeps it open followed a job live, and its copy of the job's file was the same as GitHub's log of the job. Job hooks are not needed, and `docker logs` has the runner's trace (current step, results) but not the steps' output. Measurements, scripts and runs: [spikes.md, point 4](spikes.md#point-4-live-logs-11).

### Storage

Everything lives in the app's data folder (`~/Library/Application Support/backyard/`, or `BACKYARD_DATA_FOLDER` for a run from source, see "Build and install"). There is no database server.

| Data | Where | Why |
|---|---|---|
| Settings (capacity, how often to poll GitHub, how long logs are kept, how large a log copy and a job's folder may grow; later menu bar…) | `settings.json` | Small, rarely changes |
| Repo list: name, paused, Docker access | `repos.json` | Small |
| GitHub tokens: the app's and `RUNNER_STATUS_TOKEN` | `tokens.json`, encrypted with Electron's `safeStorage`, whose key the macOS keychain holds | Secret. The app needs `RUNNER_STATUS_TOKEN`'s value to set it in each repo it adds |
| Runner program for the gates, and one folder per gate | `runner/<version>/` and `gates/<owner>/<repo>/` | A gate folder holds the gate's registration, including its private key, so it stays on the Mac and out of any repo. The app deletes it when it removes the gate |
| Running and waiting jobs, gate status | Memory only | Live state. GitHub is the source of truth, so after a restart the app asks again |
| Job history | SQLite, `history.sqlite` | Grows every day; the History screen filters and pages through it |
| Job logs | `logs/<job name>.log`, plain text, one per job, copied from the runner's page for the whole job while it runs | Can be large. History stores only the file path. Logs older than 30 days are deleted (setting), and the history forgets their paths. The copy is capped (setting), because the job writes it |
| The control socket | `backyard.sock` | Only while the app runs. The CLI finds the app there (see "The control socket"). The data folder is mode 0700, so only my user can reach it |
| Electron's own files (its single-instance lock, caches) | `electron/` | Electron's `userData` folder, moved into the data folder, so one data folder has one running app and Electron's files stay apart from Backyard's |
| The runner's `_diag` folder of a running job | `job-folders/<container name>/`, mounted into that job's container only | Where the runner writes the job's log. Written by the job, so read as untrusted; deleted together with the container. On start, the app deletes every folder there that has no running container of that name, left behind by a crash or a hard shutdown (like leftover gates) |

Backyard keeps its own history because GitHub does not know the Backyard-specific parts: whether a job ran on the Mac or on GitHub, why it went to GitHub (Mac full, fork PR, drained on quit), and how long it waited in the queue.

SQLite is reached through Node's built-in `node:sqlite` (`DatabaseSync`), which Electron ships (see below), with plain SQL and prepared statements: the history is one table, `jobs`, so Drizzle (typed queries in TypeScript) would add a dependency for little. Each row is one finished job: repo, workflow, job, branch, GitHub's job id, run URL, where it ran (`mac` or `github`), why it went to GitHub (`mac-full`, `fork-pr` or `drained`; `fork-pr` stands for every untrusted run so far, see #76), result (`passed`, `failed` or `cancelled`), when it finished, how long it waited and ran, its log file's path, and how many log pages the copy ignored (see "Security"). The History screen pages through it newest first and filters by repo, result and place. The table's version is SQLite's `user_version`, 1 for the first table and 2 since the column for ignored log pages: a later change to the table raises it and adds a migration from the version before, and the app refuses to open a history from a newer version (a build from an older commit) rather than write into a table it does not know.

From the milestone 2 spike (#13): use `node:sqlite`. The current Electron, 45.6.1 (2026-12-03), ships Node 24.23.0, where `node:sqlite` needs no flag and is at "Stability: 1.2 - Release candidate" since Node 24.15.0 ([Node 24 docs](https://nodejs.org/docs/latest-v24.x/api/sqlite.html)). Electron 46, stable on 2027-01-05 by its schedule, ships Node 26.14.0, where it is a release candidate since 25.7.0 ([Node 26 docs](https://nodejs.org/docs/latest-v26.x/api/sqlite.html); versions from [Electron's release list](https://releases.electronjs.org/)). All read 2026-12-06. A short script ran in Electron 45.6.1, as plain Node (`ELECTRON_RUN_AS_NODE=1`) and in the main process after `app.whenReady()`: it created a table with `DatabaseSync`, inserted two rows with a prepared statement and read them back, with SQLite 3.54.1 and no warning. The reasons and how it was checked: [spikes.md, point 9](spikes.md#point-9-the-job-history-database-13).

How the storage adapter (`packages/core/src/adapters/storage/`) keeps the files:

- **Writes are atomic.** A JSON file is written to a new file of its own, flushed to disk and renamed over the old one, one save after the other, so neither a crash, a power loss nor two saves at once can leave half a file. A save that its own schema would refuse on the next load fails and leaves the file as it is. Only the app opens the data folder; the CLI asks the app, so no file needs a lock between processes.
- **A file the app cannot read does not stop it.** A JSON file that is not JSON, or does not match its schema (broken, or from an older format), gives the defaults, and is moved aside as `<name>-broken-<time>.json`, so nothing is lost; loading answers where it went, so the app can say so. For `repos.json` that means an empty repo list until I restore it. A missing file gives the defaults without a backup. A setting added later gets a default, so an older settings file still reads.
- **Tokens.** Core never imports Electron: the token store takes an encryption passed in, with the shape of Electron's `safeStorage` (`encryptString`, `decryptString`), and the desktop app (#25) passes `safeStorage` itself. The tests use a stand-in encryption and an in-memory token store. The CLI never reads a token; it asks the running app. Because the app is not signed, the keychain may ask after each new build whether Backyard may use its key (not tried yet, #76: the first runs from source, in #25, read no token, so they never reached the keychain); refusing it makes the tokens unreadable until it is allowed.

## GitHub access

- **The app** uses one fine-grained personal access token, stored encrypted with a key the keychain holds (see "Storage"). A fine-grained token reaches only the repos chosen when it is made, with only the permissions chosen there. It needs Actions, Administration and Secrets (each read and write) and Metadata (read-only) on every repo Backyard serves.
- **`RUNNER_STATUS_TOKEN`** in each repo is a separate token with only "Administration: read" (and Metadata). It can read but change nothing: no settings, no runners, no code. It is one token for all repos Backyard serves, so a copy leaked from any one repo, public or private, reads the runner lists, the other read-only administration data (such as settings) and the metadata of every one of them, the private ones included.

From the milestone 2 spike (#13): the app needs a fine-grained token with Actions, Administration and Secrets (each read and write) and Metadata (read-only) on the repos it serves; `RUNNER_STATUS_TOKEN` needs Administration (read-only) and Metadata only. Every endpoint the design uses works with fine-grained tokens, so no classic token is needed. The catch is "Administration: write": runners need it, and it also lets the token change settings and delete the repo (see "Security"). Every call tried: [spikes.md, point 6](spikes.md#point-6-token-permissions-13).

### Calls the app makes

Every call and the permission it needs, from [GitHub's list of permissions per endpoint](https://docs.github.com/en/rest/authentication/permissions-required-for-fine-grained-personal-access-tokens) (read 2026-12-06). All of them work with fine-grained tokens. The app's GitHub adapter makes no other call. The gates adapter makes two more, without a token: it reads the runner's SHA-256 from the release notes of `actions/runner` and downloads the runner from that release (see the end of this section).

| What for | Endpoint | Permission |
|:--|:--|:--|
| Polling: waiting runs | `GET /repos/{owner}/{repo}/actions/runs?status=queued` and `?status=in_progress` | Actions: read |
| Polling: their jobs (status, labels, the runner that took a job) | `GET /repos/{owner}/{repo}/actions/runs/{run_id}/jobs` | Actions: read |
| Trust check (event, head repository), run links | `GET /repos/{owner}/{repo}/actions/runs/{run_id}` (also in the runs list) | Actions: read |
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
| API budget | The `x-ratelimit-*` headers of every answer, 304s included (no call of its own) | none |
| Action archives for the cache (see "The job image") | `GET /repos/{owner}/{repo}/tarball/{ref}` of the action's repo | none for public actions: a fine-grained token can read every public repo ([GitHub docs](https://docs.github.com/en/authentication/keeping-your-account-and-data-secure/managing-your-personal-access-tokens), read 2026-12-06) |

The app makes these calls through the GitHub adapter in `packages/core/src/adapters/github/`: an interface (`github.ts`, which lists the permission each method needs), its Octokit implementation, and a fake in memory for the tests of the code that uses it. The interface knows nothing about authentication: the Octokit implementation asks for the token of the repo before each call, so a new token takes effect at once, and a GitHub App could hand out the installation token of the repo's owner the same way. The adapter's errors name the request and GitHub's answer, never the token, and Octokit's console logging is off. A secret's value is encrypted for GitHub with a libsodium sealed box (`libsodium-wrappers`, the library GitHub's docs use), as Node has no XSalsa20-Poly1305 of its own. The polling requests are conditional (see "One fresh container per job"); the rate limit comes from the headers of every answer, so `GET /rate_limit` is not needed.

The gates adapter (`packages/core/src/adapters/gates/`) gets the runner program from `actions/runner`, a public repo, so it sends no token: the release notes of the version it installs come from `GET https://api.github.com/repos/actions/runner/releases/tags/v{version}` (no permission; GitHub allows 60 such calls an hour without a token, and the app makes one per runner update), and the package from the release's download link on `github.com`. The registration and remove tokens of the gates come from the GitHub adapter.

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
- `.github/workflows/release.yml` runs on every push to `main`, that is on every merged release pull request. semantic-release (configured in `.releaserc.json`) reads the commits since the last `v*` tag: `fix`, `perf` or a revert made by git or GitHub makes a patch release, `feat` a minor one, `!` or a `BREAKING CHANGE:` footer a major one, and a merge with only other types releases nothing. It pushes the `vX.Y.Z` tag and writes a GitHub release with the notes; nothing is committed back. Then `scripts/release/move-major-tag.sh` points the major tag at the new release: `v1.2.3` moves `v1`, and `v2.0.0` creates `v2` and leaves `v1` on the last `v1` release.
- The version covers the whole repo, but only the action is released, so a commit is marked breaking only when it breaks the action for the repos that use it.
- semantic-release stays on version 25 and its `conventionalcommits` preset on 9, held there by rules in `renovate.json`: semantic-release 26 needs a newer Node than the release action runs on.
- Before a release pull request is merged, fundo tries the exact commit it will release (see "Testing"), so `v1` only moves to versions fundo has used. The steps are in `CONTRIBUTING.md`, "Releases".
- **Image tags.** CI publishes the job image and the Docker-in-Docker image, and the app pins one tag of each. A tag is the version of the image it is built on, then a build number: `2.338.2-5` is the job image on GitHub's runner image 2.338.2, from the fifth merge into `development` that changed `images/runner/`. `scripts/images/image-tag.sh` works it out from the repo alone: the base version is the one `ARG <NAME>_VERSION=` before the Dockerfile's first `FROM` (the one its Renovate comment updates), and the build number counts the commits on `development`'s own line of history (`git rev-list --first-parent`: a pull request merged with a merge commit or squashed counts once, a rebased one once per commit) that changed the image's folder. The number only grows. A pull request's CI run shows the tag its merge will publish, as long as nothing else that changes the image is merged first. Every merge that changes the folder makes a new number, a change to its README too.
  - Why this scheme: the tag says which runner (or Docker) version is inside, which the app needs, because its gates run the same runner version as the job image; no counter is stored anywhere; and the same rule serves both images. It has no `v` and starts with the base version (`2.338.2-5`), so it cannot be mistaken for the action's `vX.Y.Z` releases, and it cannot collide with them: those are git tags in this repo, image tags live on GHCR.
  - Alternatives: the image's own semver from the Conventional Commits that touch its folder (a second semantic-release, whose tags would look like the action's); the base version plus the workflow's run number (unknown on the pull request, and it jumps with unrelated runs); dates or commit SHAs (they say nothing about what is inside).
  - Published from `development`, not `main`. Only the app uses the images, through a pinned tag, so a new image changes nothing until a pull request moves the pin, and it is ready as soon as the change that makes it is merged. Publishing from `main` would tie the images to the action's releases, and `main`'s own merges would count differently.
  - A published tag never changes. `.github/workflows/publish-images.yml` runs after every merge into `development` that touches `images/`, `scripts/images/` or the image workflows, and builds and pushes only an image whose tag GHCR does not have yet (`scripts/images/is-published.sh`). So a merge that changes only the workflows, or a re-run, pushes nothing. Runs wait for each other, so two never push the same tag; of several waiting runs GitHub keeps only the newest, so a number in between can stay unpublished, but the newest tag holds every change. There is no `latest` tag. The push uses the workflow's own `GITHUB_TOKEN` with `packages: write` and no other secret.
  - **The packages are public.** Both images came out public on their first push from this public repo's workflow and pull without a login (#18, #52). If a package ever shows as private, only Philip can change that, in the package's settings under "Danger Zone"; a workflow cannot.
  - The app pins one tag of each image in `packages/core/src/adapters/docker/docker.ts` (`JOB_IMAGE` and `DIND_IMAGE`). Renovate does not update these pins yet (#76): a pull request moves them by hand after a new image is published. For Renovate to update the pin: Renovate's Docker versioning reads `-5` as a variant, like `-alpine`, and would never propose `-6`, so the pin needs a regex versioning with a build part. GHCR has no release dates, so the 14-day delay must be off for Backyard's own images.
- The app has no releases: it is built from source on my Mac.
- Branches follow my usual flow: work branches into `development`, release pull requests from `development` into `main`.

## Testing

- **Core:** Vitest through `vp test`, with fakes for GitHub, Docker and the gates' processes, files and runner downloads. The rules zone is pure logic, so most tests need no fakes at all. The gates' real process runner and files are tested against real child processes and a temporary folder: stand-in programs take the place of the runner, so no test registers a gate. The job loop is tested on these fakes and a fake clock: one job end to end, more jobs than slots, both capacity modes, Docker going away during a job, a restart with a container still running and jobs waiting, the trust check, extra runners, failed starts and a stop during a start. The log copy is tested against a temporary folder with the job's tricks: a link, a FIFO, a `pages` folder swapped for a link, too many pages, long lines. Storage is tested against a temporary folder, never the real data folder, and the history against an in-memory SQLite database. Under Node older than 24.15, `node:sqlite` prints an "experimental" warning in the tests; it still works without a flag.
- **Docker integration:** `docker.integration.test.ts` runs the Docker adapter against real Docker with the pinned Docker-in-Docker image and an image built on the pinned job image whose `run.sh` only reports what the job can reach. It runs only with `BACKYARD_DOCKER_TESTS=1`, so the pre-commit hook never starts containers on the Mac; CI's `docker` job runs it on GitHub's arm64 Ubuntu runner (`ubuntu-24.04-arm`), because both images are published for arm64 only, and sets the same kernel setting as the dind smoke test (see "Docker").
- **Control socket:** each message goes through a real socket in a temporary folder to a real core on the fakes above: every message once, bad JSON, an unknown type, wrong fields, a message over 64 KB, a silent client, clients that go away, many at once, the event stream and a client that does not read it, the file's and the folder's modes, a socket left by a killed process, another app on the socket, a file that is not a socket, a path that is too long, and quitting with open connections. They never touch the real data folder.
- **Desktop host:** the main process's logic is tested against a stand-in for Electron's `app` and a stand-in core: core starts once the app is ready, after the control socket, quitting closes the socket and waits until core has stopped or 30 s have passed, a second start exits. core's own tests check with the gates' fake that stopping it stops every gate it started, also when the stop comes during the start. Electron itself is checked with `bun run app:check` (see "Build and install"), and by hand with `bun run app:dev`.
- **Window:** Playwright opens the React window in a normal browser, with a fake core behind the messages. It does not cover Electron itself.
- **`pick-runner` action:** unit tests of its rule and its shell glue (Vitest runs the scripts, with a fake `curl` in place of GitHub), test jobs in Backyard's CI (`ci.yml`) that run the action without a token and put its answer in `runs-on`, then fundo as the canary: before a release pull request is merged, fundo runs the action from the commit at the head of `development`, pinned by its full SHA, because the new `vX.Y.Z` tag exists only after the merge. The release's tag points at the merge commit on `main`, which holds the same files.

- **Images:** a pull request that changes an image, the image scripts or the build workflow builds it for arm64 and runs the image's `smoke-test.sh`; the publish workflow runs it again before every push. Vitest runs the tag and publish-check scripts in `scripts/images/` against temporary git repos and a fake `curl`.

## Repo tooling

Same setup as my other repos:

- bun workspaces, Vite+ (`vp` for test, lint, format, check), TypeScript 7.
- fallow (dead code, duplication, complexity, boundaries), in a husky pre-commit hook and in CI. The hook's `fallow audit` compares with the commit where the branch left `development`, like a pull request.
- actionlint (checks workflow files, with shellcheck over their `run:` scripts), zizmor (security checks for workflows and actions) and shellcheck over every `.sh` file, since Backyard ships an action.
- actionlint does not look inside `action.yml`, so composite actions (notably `actions/pick-runner`) keep their shell logic in `.sh` files, where shellcheck covers it, and their `run:` steps stay one-line calls.
- Branch-name check, and one "All checks passed" job as the only required check. Rulesets (repo settings, no file in the repo) protect `development` and `main`: changes only through a pull request with that check green, no force-push, no deletion, no bypass. `main` takes only merge commits, so release PRs keep it on the same history as `development`.
- CI (`.github/workflows/ci.yml`) runs on pull requests into `development` and `main` and on pushes to them, always on GitHub-hosted runners: `ubuntu-latest`, and GitHub's arm64 runner for the image builds and the Docker integration tests. It repeats the hook's checks, runs the Docker adapter's integration tests, runs `fallow audit` as the pull request gate and the full fallow run on pushes, checks commit messages, branch names (`<type>/<kebab-case>`; `main` only takes `development`), runs actionlint, shellcheck and zizmor, builds every image the pull request changes and runs its smoke test (`build-image.yml`, which `publish-images.yml` also uses after the merge), and runs the `pick-runner` action the way other repos call it: without a token it must answer `ubuntu-latest`, and a second job puts that answer in `runs-on`. "All checks passed" fails unless every job succeeded or was skipped only because it belongs to the other event.
- Self-hosted Renovate (`renovate.json`, run by `.github/workflows/renovate.yml` on `ubuntu-latest` with the `RENOVATE_TOKEN` secret): one grouped weekly PR into `development` on Saturdays (shared with nightbar), on an `update/` branch with Conventional Commit messages so it passes CI's checks. 14-day minimum release age, the same as `bunfig.toml`; security fixes skip the weekday and the delay. Renovate merges the PR itself on a later daily run, only when every check is green. It covers the bun workspace (the root `catalog` only from Renovate 45.14 on, the first version that reads bun catalogs), actions (pinned by SHA), and tool versions pinned in workflows or the images' Dockerfiles with a `# renovate:` comment. actionlint's download is checked against a SHA-256, and Renovate updates that hash together with the version, from the release's checksums file.
- The Node version is set once, in `.nvmrc`: the Node that the app's Electron runs (Electron 45.4.1 runs Node 24.22.3), because core runs in Electron's main process and its tests, `node:sqlite` included, should run on the same Node. CI's setup-node reads it, and `nvm install` installs and switches to it. When the shell runs another major version, the pre-commit hook puts an nvm install of the right one first on `PATH`, and stops with a plain message when there is none, since `vp` on an older Node fails with an unclear error. Renovate keeps `.nvmrc` on Electron's major version (a rule in `renovate.json`); an Electron update that moves to a newer Node needs that rule and `.nvmrc` lifted with it.
- The bun version is set once, in `packageManager` in the root `package.json`; CI's setup-bun reads it. `renovate.json` repeats it as `constraints.bun`, so Renovate rebuilds `bun.lock` with the same bun, and Renovate updates both in the same PR.
- The job image's base image needs its version from GitHub releases. Renovate holds back an update that has no release date, and it gets release dates for Docker Hub images but not for GHCR, so a plain `FROM ghcr.io/actions/actions-runner:<tag>` would never be updated. So the Dockerfile puts `# renovate: datasource=github-releases depName=actions/runner extractVersion=^v(?<version>.+)$` right above `ARG RUNNER_VERSION=…` (the image tags have no `v`, the release tags do), then `FROM ghcr.io/actions/actions-runner:${RUNNER_VERSION}`. GitHub releases have dates, so the 14-day delay works. Renovate's Dockerfile manager still reads that `FROM` through the `ARG` and lists it as waiting forever, so `renovate.json` turns it off for that image with a package rule, like the one for `ghcr.io/renovatebot/renovate`.
- The Docker-in-Docker image's base, `docker:<version>-dind-rootless` from Docker Hub, gets no release dates either: Docker Hub shows a signed-out client only the first 1,000 tags of an image (later pages answer 403), the `docker` image has over 3,000, and Renovate then falls back to the registry, which has no dates, and holds every update back (tested with a local Renovate run). So its Dockerfile puts `# renovate: datasource=github-releases depName=moby/moby extractVersion=^docker-v(?<version>.+)$` above `ARG DOCKER_VERSION=…` (Docker's engine releases are tagged `docker-v29.10.1`; the repo's other release tags, such as `api/v1.57.0`, do not match and are ignored), and a package rule turns off the Dockerfile manager for that `FROM`, which would otherwise write the whole tag, `-dind-rootless` included, into the `ARG`. The image on Docker Hub follows a release within a day, well inside the 14-day delay.
- Claude Code is the only coding agent in this repo. `CLAUDE.md` holds the commands, the gates, the rules and the notes for Claude; `CONTRIBUTING.md` is the short start for people.

## Security

- Untrusted events, such as fork pull requests, never run on the Mac. `pick-runner` sends them to GitHub, and because a fork pull request can name `backyard` (in any case) or `self-hosted` itself, the app also checks the run of every queued job of a repo that a Backyard runner can take before it starts a runner there, and cancels an untrusted one (see "One fresh container per job"). A runner that took an untrusted job before a poll showed it is stopped at once, so a stranger's code can run for a few seconds before that (see "Known limitations"). Optionally, the app sets "Require approval for all outside collaborators" when it adds a public repo; whether it must is open (#76).
  - Tests, in core's `rules`: one case per event type for the trust check: `push`, `pull_request` from the same repo and from a fork, `pull_request_target`, `workflow_dispatch`, `schedule`, `merge_group`, and `workflow_run` started by a fork's pull request. A repo with one trusted and one untrusted queued job starts no runner (in the job loop's tests, with a runner that took an untrusted job and a re-run of a cancelled run). Not tried yet, and the condition for running public repos' jobs on the Mac: one check end to end in `backyard-test`, where a pull request from a fork with `runs-on: backyard` is cancelled and no container starts. It needs a second GitHub account (#76).
- The control socket (see "The control socket") is reachable by my Mac user only: its folder is 0700 before it exists, and the socket 0600. It answers no token, and the CLI never reads one.
- A gate cannot run a job: its `Runner.Worker` is a stub that fails any job that names `backyard-gate`, so nothing ever runs on macOS outside a container. Gates are registered with `--disableupdate` and must stay so, because a self-update would bring back the real `Runner.Worker`; the app updates them itself (see "Gate runners").
- Every job runs in its own fresh container, deleted afterwards. It cannot see my home folder, SSH keys or keychain, because nothing from the Mac is mounted except the cache volumes and the job's own, empty `_diag` folder.
- **The job's `_diag` folder is the job's to write.** The runner and the job's steps run as the same user, so a step can write any file there, and did in the spike (a file, and a symlink to `/etc/hosts`, which on the Mac points to the Mac's `/etc/hosts`). The app reads that folder as untrusted input:
  - It reads only files in `pages/` named like the runner's pages (`<id>_<id>_<n>.log`), and never writes into the folder or uses a path read from it.
  - `pages` must be a real folder: the app checks it with `lstat` before each listing and before opening any page, and refuses the folder for the rest of the job once it is a symlink or not a folder. `O_NOFOLLOW` covers only the last part of a path, and the job could otherwise point `pages` at any folder of the Mac (a relative link works without knowing my user name). A short race remains: the job can swap `pages` for a link and back between the check and the open, because Node has no `openat`; checking `pages` again after the open narrows it.
  - It opens each page with `O_NOFOLLOW | O_NONBLOCK` and then checks with `fstat` that the open file is a regular file. Without `O_NONBLOCK`, opening a FIFO blocks before any check can run (tested), and in Node each blocked open holds one of libuv's four thread-pool threads, so a few FIFOs would stall all file access of the app.
  - It opens at most a few hundred pages per job (the spike uses 500), ignores the rest and notes that in the job's history. It closes a step's page once the next step's page appears; only the job's page stays open. Every open page uses a file descriptor of the app's main process, which also runs the other jobs, the gates and SQLite, so tens of thousands of fake pages would otherwise break the whole app.
  - It splits lines longer than 64 KB into 64 KB pieces, in the copy and in the window. A real log line is far shorter, and a single line of many megabytes would otherwise sit whole in memory and in one row of the window; splitting instead of cutting keeps every byte up to the copy's cap.
  - It shows the text as text: it holds ANSI colour codes, which the window turns into colours, never into HTML.
  - It stops copying a job's log at a size limit (setting, 100 MB). That protects the copy, not the disk: the job writes straight into its folder on the Mac's disk. So the app also checks the folder's size every 10 s, without following its links, and stops the container above a limit (setting, 1 GB). This is not a new kind of risk: everything a container writes already ends up on the Mac's disk, in OrbStack's disk image.
  - It deletes the folder with the container, and on start every leftover folder (see "Storage").

  Each job gets its own folder, so a job cannot reach another job's log or the app's data. The runner's trace in `docker logs` is no more trusted: a step can write to the runner's output too, as the same user.
- **The cache volumes are not clean state.** What a job writes into its repo's volume stays there, and later jobs of that repo run it without any check: bun's cached packages, Playwright's browser, and tools in the tool cache, such as the `node` that `setup-node` puts on the `PATH`. So one compromised dependency in a trusted push, for example a `postinstall` script, can plant code that every later job of that repo runs, with that repo's `GITHUB_TOKEN` and secrets, until the volume is wiped. One volume per repo keeps this inside the repo. The action archives, which jobs of every repo run, are mounted read-only and written only by the app. I accept the rest of this risk for the speed (see "Job caches" in Decisions); the app can wipe a repo's volume.
- **Docker access is off by default**, a per-repo setting, only for my own repos. How a job gets Docker decides what it can do (tested with `spikes/docker-access/reach.sh` in #12, see [spikes.md, point 5](spikes.md#point-5-docker-access-12)):
  - **The Mac's Docker socket** (not used). The job then controls all of Docker on the Mac. It sees, stops, deletes and reads every container, image and volume, other projects' included (their databases, their settings and secrets), every other repo's cache volume, and the other running job containers: `docker inspect` shows a container's environment, including its one-time runner registration, and `docker exec` runs code in it with that job's secrets. It can start a container with any Mac folder mounted (the whole home folder, SSH keys, the app's data folder with the gates' private keys) or a privileged container, which can mount the Docker VM's disks or, through OrbStack's file sharing, the Mac's whole file system by itself. In effect, the job runs as my Mac user.
  - **Its own Docker-in-Docker** (rootful, not used). The job sees only its own Docker, but that Docker is root in a privileged container, so a privileged container the job starts there can still mount the Docker VM's disks (with every volume of the Mac's Docker) and the Mac's file system, and wrote a file into a Mac folder in the test.
  - **Its own rootless Docker-in-Docker** (the design, see "Docker"). The job sees only its own containers, images and volumes, and the Mac's folders do not exist for it. Its Docker runs as an unprivileged user in a user namespace, so a privileged container there is privileged only inside it: reading the Docker VM's disk, raw or by mounting it, and mounting the Mac's file system were refused. What stays: the job runs any image and any code with its secrets and reaches the network like every job, and the dind container itself must run `--privileged` (rootless Docker needs it), so a kernel bug in user namespaces would be a way out. This is weaker than a VM per job.
  - The rules above stay as they are with the design: the repo's cache volume, the action archives and the job's `_diag` folder are mounted in the job container only, the dind container gets no Mac folder and only one other volume of the Mac's Docker: the runner's `externals`, shared by the jobs of all repos and mounted read-only. Rootless Docker cannot make a read-only mount writable again (a privileged container in it could not write to it, remount it or bind-mount it writable, tested), so a job cannot change what other repos' jobs run. The trust check of queued runs matters even more. With the Mac's socket every one of them would break: a job could write into another repo's cache volume, into the action archives (by mounting their Mac folder writable) and into other jobs' `_diag` folders, and read the app's data.
- **The app's token can do much more than Backyard needs.** Runners need "Administration: write", and GitHub has no narrower permission for them: the same permission can change a repo's settings, add collaborators and delete the repo. Actions and Secrets write can cancel any run and overwrite any Actions secret. So the token reaches only the repos Backyard serves, has an end date, is kept only encrypted, with a key the keychain holds (see "Storage"), never goes into a log or a container, or into a file unencrypted (a one-time runner gets only its own registration), and the GitHub adapter makes only the calls in "GitHub access". `RUNNER_STATUS_TOKEN` is the one that sits in the repos, and it can only read.
- Backyard's repo holds no secrets. The app keeps its GitHub token and `RUNNER_STATUS_TOKEN` encrypted with Electron's `safeStorage` (backed by the macOS keychain).

## Known limitations

- **Personal GitHub account.** Runners can only be registered per repo (account-wide runners need an organization). The app handles this: one gate per repo, one-time runners per job. `RUNNER_STATUS_TOKEN` must be set in every repo (the app can do it).
- **Adding a repo starts in GitHub's settings.** Both tokens list their repos, and a fine-grained token cannot be made or changed through the API, so before the app can add a repo I add it to both tokens by hand. When a call for a repo answers 403 or 404, the app says which token lacks the repo. Both tokens also expire. The app reads each token's end date from GitHub's answers (the `github-authentication-token-expiration` header; for the status token from one call of its own, such as listing a repo's runners; not checked yet) and warns before it.
- **A Backyard runner also takes jobs on `self-hosted`.** A one-time runner has the label `self-hosted` next to `backyard` (GitHub's docs show it; not yet seen in a real answer), so in a repo Backyard serves, a job on plain `self-hosted` also waits for Backyard and can run on the Mac. A repo should not also have its own self-hosted runner for such jobs; fundo's `fundo-mac` goes away with #29. If GitHub gives the runner more labels (an OS or CPU type, say), the trust check would not see jobs on them, so the app fails closed: when a `generate-jitconfig` answer names a label it did not know, it deletes that runner, starts none in that round, and from the next poll on lists the jobs on that label for the trust check. The app can store the labels it learns this way and pass them to the adapter after a restart.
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
- **OrbStack is free for personal use only.** Running jobs of a repo I am paid for (client work, freelance, my employer's) on the Mac needs an OrbStack license (8 USD per user per month) or a switch to Colima (see "Docker").
- **A fee for self-hosted runners may come back.** GitHub postponed its 0.002 USD per minute charge for self-hosted runners in private repos without a new date. At today's usage it would be about 1.50 USD a month, inside the included usage.
  - From the milestone 2 spike (#13): there is no fee today. On 2025-12-16 GitHub announced a "cloud platform charge" of 0.002 USD per minute for self-hosted runners in private repos from 2026-03-01, counted against the plan's included usage, and a day or two later postponed it "to take time to re-evaluate our approach", without a new date ([GitHub changelog](https://github.blog/changelog/2025-12-16-coming-soon-simpler-pricing-and-a-better-experience-for-github-actions/), [GitHub's 2026 pricing page](https://github.com/resources/insights/2026-pricing-changes-for-github-actions), [The Register, 2025-12-17](https://www.theregister.com/2025/12/17/github_charge_dev_own_hardware/)). GitHub's billing docs list self-hosted runners as free and not taken from the included usage ([Actions billing](https://docs.github.com/en/billing/concepts/product-billing/github-actions)). All read 2026-12-06. If the fee came back as announced, Backyard at today's usage would add about 1.50 USD a month, taken from the included usage first, so most likely nothing. It does not change the design. How the estimate was made: [spikes.md, point 8](spikes.md#point-8-githubs-fee-for-self-hosted-runners-13).
- **Docker access is tested with OrbStack only.** Docker Desktop and Colima run privileged containers and rootless Docker-in-Docker too, but were not tried. Colima's VM runs Ubuntu, which may restrict user namespaces the way GitHub's Ubuntu 24.04 runners do (see "Docker"); not checked.
- **Gate offline delay.** When a gate ends without a clean stop (the Mac crashes, or the gate's own process is killed), GitHub shows it online for about 43 s more. Pick jobs in that window send work to the Mac, and it waits there until the Mac is back. A gate started again in that state needs about 2 more minutes to come online, because GitHub still holds its old session. A crash of the app itself does not cause this: the watchdog stops the gates cleanly within a second or two. Mac sleep and network loss are still to be measured (#76).
- **The live log comes in pieces.** The runner writes a step's output to its log file 4 KB at a time and the rest when the step ends, and nothing can change that from outside. A step that prints a lot (tests, installs) shows up within about 0.3 s; a step that prints a line now and then, such as a slow build, shows its lines only when 4 KB have gathered or the step ends. GitHub's own page shows every line as it comes, because the runner sends lines to GitHub directly, which the app cannot read. The complete log is not affected. The current step's name and its result are live (from the runner's trace).
- **Gate memory.** Each idle gate uses about 77 MB (what Activity Monitor shows), so ten repos cost about 0.8 GB. Its CPU use is close to zero.
- **A runner can take an untrusted job before the app sees it.** A one-time runner takes any job of its repo. While one waits for its job (about 7 s after each start, and up to its 60 s grace when its job went away), a fork's job on `runs-on: backyard` that is queued in the same repo can reach it before the next poll. The app then stops the container within a round (about 2 s) and cancels the run, but the fork's first steps may have run on the Mac in a container (for a fork's pull request GitHub passes no secrets of the repo, only a read-only token). "Require approval for all outside collaborators" on a public repo keeps a stranger's run from being queued at all until I approve it; whether the app must set it is open (#76).
- **Some jobs get no history row.** A job that starts and ends between two polls, in a repo with more than 10 jobs seen meanwhile, may not be found; neither may a job whose result GitHub does not give within about 10 s after its container ended (the app reports that one). A job that ended while the app was not running gets none either: its container is removed as a leftover.
- **An adopted job's log misses its start when the job's log is long.** After a restart, the app copies the job's log again from the pages the runner still holds. The runner deletes each page of the job's log once it has uploaded it, so the part of a long log that rolled over before the restart is missing from the copy.
- **After a job ends, its gate comes back at the next round.** The round's poll answer is from before the end and still shows the job queued, so the capacity count holds it one more round (about 2 s).
- **The app finds Docker at its default socket.** The Docker adapter uses dockerode's default: `DOCKER_HOST`, else `/var/run/docker.sock`. On the Mac that is a link to Docker Desktop's socket, which does not exist while only OrbStack runs, so the app saw Docker as gone until `DOCKER_HOST` pointed at OrbStack's socket (`~/.orbstack/run/docker.sock`). How the app finds OrbStack is open (#76).
- **Gate updates by the app.** Gates are registered with automatic updates turned off, because a self-update would replace the gate's `bin/` and bring back the real `Runner.Worker`. The app has to update them within 30 days of each runner release, or the gates are expected to stop working and every job silently goes to GitHub. A Renovate bump of the runner version reaches the Mac only when I rebuild the app, so the app warns before the deadline (which issue builds the warning: #76).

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
| Electron's own files | Electron's `userData` in `electron/` inside the data folder | One data folder has one running app (the single-instance lock lives there), and Electron's files stay apart from Backyard's | Electron's default, `~/Library/Application Support/<app name>`: for an app named Backyard that is the data folder itself on the Mac's case-insensitive disk, so Electron's files would mix with Backyard's |
| GitHub sign-in | Fine-grained personal token; GitHub App later | Quick to set up; adapter allows the switch | GitHub App from the start |
| Token permissions | App token: Actions, Administration and Secrets read and write, Metadata read-only. `RUNNER_STATUS_TOKEN`: Administration and Metadata read-only. Both on "Only select repositories", the repos Backyard serves | The least that covers every call (see "GitHub access"); every endpoint works with fine-grained tokens | "All repositories" (no step per new repo, but reaches every repo); a classic token (`repo` scope: everything in every repo) |
| `RUNNER_STATUS_TOKEN` | One token for all repos, made by me, set as each repo's secret by the app | Fine-grained tokens cannot be made through the API, so every token is a manual step and a renewal. The price: it can only read, but a copy leaked from any one repo reads the administration data and metadata of every repo Backyard serves, private ones included | One token per repo (a leaked secret reads only its own repo, but one more token to make and renew per repo) |
| Job image and Docker-in-Docker image | Built in CI, published to GHCR, pinned by the app | Repeatable and versioned | Built on the Mac |
| Image tags | `<base version>-<build>`, such as `2.338.2-5`, from the Dockerfile and the merges into `development` that changed the image; published from `development` only; a tag is never pushed twice | Says what is inside, needs no stored counter, cannot be mistaken for the action's `vX.Y.Z` | The image's own semver; run numbers; dates or SHAs; publishing from `main` |
| Job history database | SQLite through Node's built-in `node:sqlite`, with plain SQL | Comes with Electron's Node, without a flag, as a release candidate (tested in Electron 45.6.1); no native module to rebuild for each Electron version. The history is one table, so typed queries are not worth a dependency | `better-sqlite3` (a native module electron-builder rebuilds for each Electron; nearly the same API, so it stays the fallback); Drizzle on top |
| CLI transport | A Unix socket in the data folder, mode 0600 in a 0700 folder; one message per connection as a line of JSON, one line back; `subscribe` streams events as lines | File permissions keep other users out with no secret to hand out; a line of JSON is easy to send from a test or `nc -U`; one message per connection needs no request ids | A TCP port on `localhost` (any local user, or any web page through the browser, could reach it, so it needs a secret); one long connection with request ids (more to build, nothing gained for a CLI) |
| Token storage | `tokens.json` in the data folder, encrypted with Electron's `safeStorage`, which the desktop app passes into core | `safeStorage`'s key stays in the macOS keychain; core and its tests never load Electron, and the CLI never touches a token | Core importing `safeStorage` itself (core would need Electron in every test and in the CLI); keytar (archived, a native module) |
| Job image contents | Node (current LTS line) and bun from their official releases; only Chromium's libraries for Playwright | A leaner image, and Chromium is what fundo tests with | NodeSource's apt repository; the libraries for all three Playwright browsers |
| Releases | Tags for the action only; app built from source | Other repos depend only on the action | Also release the app |
| Window tests | Playwright in a browser against a fake core | Fast, stable, runs on GitHub's Ubuntu runners | Real Electron app; both |
| Accept signal | Per-repo gate runner | Needs nothing outside GitHub; GitHub takes it offline if the Mac disappears | Reservation endpoint through a tunnel (see Future) |
| Gate install | One shared runner install; each gate folder's `bin/` holds hard links to it | About 44 KB of disk per gate; symlinks do not work, because the runner resolves them and would keep every gate's registration in the shared install | A full copy per gate (440 MB each); APFS clone copies (`cp -c`, also free on disk but less obvious) |
| Gate safety | A stub `Runner.Worker` in each gate folder | A job that names `backyard-gate` fails within a second and runs nothing (tested) | Trusting that no workflow names the label; leaving `Runner.Worker` out (the gate then hangs as busy) |
| Gate lifetime | A watchdog per gate, a Node script run by Electron's own Node, that stops it when the app's pipe closes; leftover gates stopped on start | Also works when the app crashes or is killed: the gate is offline about 1.5 s later (tested with the spike's bash watchdog; the Node watchdog so far with a stand-in gate only, see #73) | Plain child process (outlives the app and stays online); a process group (a crash kills only the app, not its group); a launchd service (runs without the app) |
| Which job a runner ran | The poll's runner name of each running job; for a job that ended between two polls, GitHub's details of the recent jobs of its repo | A one-time runner takes any job of its repo, so the app cannot know it in advance, and the poll lists the running jobs with their runner anyway | Pairing each runner with the job it was started for (wrong whenever a runner takes another job, seen in the spike); the runner's trace (its "Job ID" is the timeline record, not the job id GitHub's API uses) |
| Job containers on quit | They keep running, and the next start adopts them | Stopping one fails a job that is under way; a restart of the app should not cost a job | Stop every job container on quit |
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

The milestone 2 spike answered these points. Each answer now sits next to what it settles, with its issue as the evidence, and [spikes.md](spikes.md) holds the measurements, scripts and runs.

1. Gate runners (#9): "Gate runners". Still open: the offline time after Mac sleep and network loss (#76).
2. Job container start (#8): "One fresh container per job".
3. The core loop and job times (#10): "One fresh container per job" and "The job image".
4. Live logs (#11): "Where the data comes from".
5. Docker access (#12): "Docker".
6. Token permissions (#13): "GitHub access".
7. Docker tool licenses (#13): "Docker".
8. GitHub's fee for self-hosted runners (#13): "Known limitations".
9. The job history database (#13): "Storage".

## Roadmap

1. **Repo setup:** bun workspace, tooling (Vite+, fallow, husky, actionlint, zizmor), CI with "All checks passed", branch-name check, Renovate, CLAUDE.md.
2. **Spike:** answer "To verify" points 1–9, build the first job image.
3. **`pick-runner` action and job image publishing:** action with tests, first `v1` release, image published to GHCR, and the rootless Docker-in-Docker image for Docker access next to it (#52).
4. **Core and CLI:** add repos, gate runners, polling with the trust check of waiting jobs (a test for each event type, see "Security"), container per job, stopping extra waiting runners, capacity rules, history. Then switch fundo to the action and retire its old `fundo-mac` runner (the old runner keeps working until then, because the action only sees Backyard's gates).
5. **Electron app:** main window with jobs, live logs, history, repos and settings; drain on quit, keep awake.
6. **Menu bar icon (optional):** status summary and quick actions.
7. **Later:** items from "Future considerations".
