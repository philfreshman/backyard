# How a job reaches the Mac

Part of Backyard's design docs; the [index in overview.md](overview.md#index) lists every section and the file that holds it.

## Pick-runner

Every workflow that wants to use the Mac starts with a short job on a GitHub-hosted runner that uses the `pick-runner` action:

```yaml
jobs:
  pick:
    runs-on: ubuntu-latest
    outputs:
      runner: ${{ steps.pick.outputs.runner }}
    steps:
      - id: pick
        uses: philfreshman/backyard/actions/pick-runner@v0
        with:
          token: ${{ secrets.RUNNER_STATUS_TOKEN }}

  test:
    needs: pick
    runs-on: ${{ needs.pick.outputs.runner }}
```

The action routes the real jobs to the Mac only when **both** are true:

1. The event is trusted: a push, or a pull request from a branch of the same repo. Fork pull requests always go to GitHub, so strangers can never run code on my Mac.
2. The repo's **gate** is online (see below).

Otherwise the jobs run on `ubuntu-latest`. Checking runner status needs a token with "Administration: read" (`RUNNER_STATUS_TOKEN` secret, as in fundo; see ["GitHub access"](github-access.md)). Without the secret, or once the token has expired, the jobs go to GitHub.

Repos point to a version tag (`@v0`), not `main`, so a change in Backyard cannot break every repo at once.

## Gate runners: the "Mac accepts work" signal

Each repo has one **gate**: a GitHub runner program on the Mac registered with only the label `backyard-gate` (no default labels). Normally no job targets that label, and a stub worker makes sure a gate can never run one (see below). Its only purpose is its status, which GitHub tracks:

- **Online** = the Mac accepts work for this repo.
- **Offline** = send it to GitHub.

All gates share one copy of GitHub's runner program (macOS arm64, the same version as the job image's runner), which the app downloads, checks against the SHA-256 in the release notes, and updates (see below). Each gate has its own folder for its registration (`.runner`, `.credentials`) and logs (`_diag`). The runner takes that folder from where its own program lives and resolves symlinks first, so a gate folder cannot simply link to the shared `bin/`. Instead the gate's `bin/` is a folder of **hard links** to the shared install's files: it costs about 44 KB of disk per gate instead of 86 MB, and needs no copy of `externals/` (Node for actions, 353 MB), because a gate never runs a step. The app registers each gate under the name `backyard-gate` with `--no-default-labels --labels backyard-gate --disableupdate --replace`, and gives the runner the registration token in its environment (`ACTIONS_RUNNER_INPUT_TOKEN`, which the runner reads like the `--token` argument), never in its arguments, which every user of the Mac can read with `ps`. It starts the gate's `bin/Runner.Listener run` directly, without the `run.sh` wrapper, and counts the gate online once the listener prints "Listening for Jobs". So the app does what `run.sh` would: when the listener exits with code 2 (a retryable error, for example a network problem at start) it starts it again after 5 s, and any other exit it did not ask for shows as a gate error in the event log and on the Repos screen.

**A gate cannot run a job.** No job asks for `backyard-gate`, but a workflow could: a job with `runs-on: backyard-gate` would run directly on macOS, outside any container. So in each gate folder, `bin/Runner.Worker` (the program that runs a job) is replaced by a three-line script that prints "A Backyard gate never runs jobs." and exits with an error. A job that reaches a gate then fails within a second without running a step, that message is its error, and the gate goes back to idle. (Leaving `Runner.Worker` out instead is worse: the gate hangs as "busy" for good.)

**Updating the runner.** Gates are registered with `--disableupdate`, and that is part of their security. A runner that updates itself does it inside its own folder: it replaces the gate's `bin/` with a full new copy, real `Runner.Worker` included, which would quietly remove the stub. So the app updates the gates itself. It unpacks the new version into `runner/<new version>/`, then for each gate builds `bin/` again from it (new hard links plus the stub) and restarts the gate. Only after that does it delete the old `runner/<version>/`; its disk space is freed only once no hard link points to the old files. GitHub expects a runner with automatic updates turned off to be updated within 30 days of each new release. If that is missed, the gate is expected to stop working (not tested; `run.sh` has its own exit code, 7, for a deprecated runner version) and every job silently goes to GitHub, so the app warns well before the deadline. While it serves a repo, core asks GitHub for the runner's releases (`actions/runner`, without drafts and pre-releases) after a round of the job loop every 12 hours, an hour after a failed check, never once core stops or while the API budget is spent, which it reports as an error event and which keeps what the last check found. When a release is newer than the runner the gates run, `status` names it with the deadline: 30 days after the first release newer than the gates' one (`runnerUpdate` in `rules/runner-update.ts`). The Repos screen shows it above the repos, amber with the days left and red once the deadline has passed, and `backyard status` prints it as a `Runner:` line; both say what to do: move the job image to a build with that runner (`JOB_IMAGE` in `packages/core/src/adapters/docker/docker.ts`, moved by hand until #76 settles Renovate for the image pins), then run `bun run app:install`, which installs the new runner and updates the gates. The app follows the job image's runner version: Renovate keeps the image's Dockerfile current, but the image the app pins moves by hand (#76), and the app is built from source, so a new runner reaches the Mac only when I move the pin and rebuild the app.

The gates run as child processes of the Backyard app and stop when the app stops, also when it crashes. A plain child process outlives its parent on macOS, so each gate runs under a small **watchdog**: the app starts it with a pipe as its standard input and never writes to it. When the app ends, also through a crash or `kill -9`, macOS closes the pipe, and the watchdog stops the gate with SIGTERM (not SIGINT, which a program started in the background by a script ignores). A clean stop ends the runner's session, so GitHub shows the gate offline within about a second. The app stops a gate on purpose (at the capacity limit, when Docker stops, on quit, and while I pause Backyard or the repo) the same way: it closes the gate's pipe or sends the watchdog SIGTERM, which the watchdog passes on to the gate. The watchdog is a small Node script that the app runs with Electron's own Node (`ELECTRON_RUN_AS_NODE=1`, the script passed with `node -e`, so it needs no file of its own), not the spike's bash script. That needs Electron's `RunAsNode` fuse, which is on by default, so the app's build must leave it on (see ["Build and install"](app.md#build-and-install)). It sends the gate SIGKILL when it has not ended 10 s after the SIGTERM, passes the gate's exit code on, and passes its output on to the app itself, so a gate never writes to a pipe whose reader is gone. An automated test kills a stand-in app with SIGKILL and checks that its stand-in gate got SIGTERM. On start, before it installs the runner version, the app also stops any gate process left over from an earlier run: it reads the gate's PID file and signals that process only if it really is `<gate folder>/bin/Runner.Listener`, because after a reboot the PID may belong to another program. The app also takes the gates offline when Docker is not running. GitHub marks a runner offline by itself when it stops checking in: about 43 s after the gate's process is killed without a clean stop. So if the Mac crashes (and, still to be confirmed in #76, sleeps or loses its network), the gates go offline and new jobs fall back to GitHub automatically; jobs whose pick job ran in those seconds wait for the Mac. A gate restarted after such an end needs about 2 more minutes to come back online, because GitHub still holds its old session.

The gates adapter lives in `packages/core/src/adapters/gates/`: the interface the app uses (`gates.ts`: install the runner version, add, start, stop and remove a repo's gate, stop leftover gates, and an event for each change of a gate's state: starting, online, offline or error) with a fake in memory for the tests of the code that uses it, and its implementation `RunnerGates` (`runner-gates.ts`). That is built on three things passed in, each with a fake for its own tests: the process runner (`processes.ts`; `NodeProcesses` with the watchdog), the files in the data folder (`files.ts`; `NodeFiles`) and the runner's releases (`releases.ts`; `GitHubReleases`), plus the GitHub adapter for the tokens. The runner version is `RUNNER_VERSION`, read from the job image's pinned tag, so moving that pin also moves the gates. A gate folder's name is the repo's in lower case, and a name that is not `owner/name` is refused, so it cannot point outside `gates/`. The calls for one repo run one after the other, in the order the app made them, so a stop made while the gate is starting (or a start made while it is stopping) is never lost.

From the milestone 2 spike (#9): an idle gate uses about 77 MB and almost no CPU; one runner install serves every gate through hard links; a gate never takes a job, and with a stub worker cannot run one; GitHub shows a killed gate offline after about 43 s, a cleanly stopped one after about 1 s; a gate outlives a killed parent unless a watchdog stops it. Not measured yet: the offline time after Mac sleep and network loss, tracked in #76. Measurements, scripts and the steps: [spikes.md, point 1](spikes.md#point-1-gate-runners-9).

## One fresh container per job

Jobs routed to the Mac target the label `backyard`. At first, no runner exists for them, so they wait in GitHub's own queue. The app then:

1. **Asks GitHub every few seconds** whether jobs a Backyard runner can take are waiting in any of my repos. GitHub has no endpoint that lists waiting jobs across repos, so it asks per repo: the repo's workflow runs with status `queued` and with status `in_progress` (a run is `queued` while none of its jobs runs, also after its pick job has finished, and `in_progress` once one runs, while others may still wait for a free slot), then the jobs of each of those runs, which carry their `status` and `labels`. A job waits for Backyard when it is `queued` and a one-time runner can take it: every label it asks for is one of the runner's labels. GitHub compares labels without case, and GitHub's docs show a `generate-jitconfig` answer whose runner has the label `self-hosted` next to the custom ones, so a job on `Backyard`, `self-hosted` or `[self-hosted, backyard]` waits for Backyard too (the spike did not record a real answer's labels; see ["Known limitations"](known-limitations.md) for how the app handles others). The same answers give the `in_progress` jobs and the runner that took each. Every request is conditional (the last answer's ETag goes out as `If-None-Match`): when nothing changed, GitHub answers 304 "not modified", which does not count against the API limit (tested). The ETag depends on the request headers too, so every request sends the same ones.
2. **Checks that every waiting job of the repo is trusted** before it starts any runner for that repo. The pick job's rule is not enough here: a fork pull request runs the workflow file from the pull request, so it can write `runs-on: backyard` (or `Backyard`, or `self-hosted`) itself and never call `pick-runner`, and a one-time runner takes any matching job of its repo, not only the one it was started for. So the app looks at the run of every queued job in the repo that a Backyard runner can take: its `event` and whether its `head_repository.full_name` is the repo itself. While any of them is untrusted (the same rule as `pick-runner`), the app starts no runner for that repo and cancels that run; the history shows why. A runner of the app that took an untrusted job before a poll showed it queued is stopped at once, and that run is cancelled too (see ["Known limitations"](known-limitations.md)).
3. When a slot is free, it asks GitHub for a **one-time (JIT) runner** registration for that repo (`POST /repos/{owner}/{repo}/actions/runners/generate-jitconfig` with the label `backyard`).
4. It starts a **fresh Docker container** from the job image, with that registration in the environment variable `ACTIONS_RUNNER_INPUT_JITCONFIG`. The runner reads it, removes it from its environment and masks it in its log, so the job cannot see it (tested). A fresh folder of the Mac is mounted at the runner's `_diag` folder, where the runner writes the job's log (see ["Where the data comes from"](storage.md#where-the-data-comes-from)). For a repo with Docker access, the app first creates the job's volumes and starts its Docker-in-Docker container, and starts the job container only once that Docker answers (see ["Docker"](docker.md#docker)); if it does not, the app deletes what it created and the registration, and the job waits for the next round.
5. The runner takes one job, runs it, and exits about half a second later; GitHub deletes the registration by itself. The app deletes the container and its `_diag` folder, and for a repo with Docker access the Docker-in-Docker container and the job's volumes. It deletes the volumes by name, because deleting a container with its volumes removes only volumes without a name.

A one-time runner takes any waiting job of its repo whose labels match, not necessarily the job that made the app start it. The app therefore counts waiting jobs and runners per repo instead of pairing them.

A runner whose job goes away before it connects (cancelled, drained on quit, or taken by another runner of the same repo) keeps waiting for a job that never comes, and its container never exits (how long the runner would wait was not tested). So in every round, when a repo has more started runners without a job than queued `backyard` jobs, the app stops the extra containers, with their Docker-in-Docker containers and volumes, and deletes their registrations, which GitHub keeps for a runner that never took a job. It gives each runner a short grace period first (the spike uses 60 s), because a job just handed to a runner leaves the `queued` list a moment before the runner shows it. Runners waiting for a job count against the capacity limit like running ones.

A crash or a hard shutdown can leave containers and volumes behind. On start, before it prepares the images or starts any job, the app deletes every job container that is no longer running, every Docker-in-Docker container, helper container and per-job volume whose job container is not running (found by the `backyard.role` and `backyard.job` labels the app sets), and a helper left from filling the externals volume, like the leftover `_diag` folders (see ["Storage"](storage.md#storage)). The cache volumes and the externals volume carry no job label and stay.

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

## The job loop

Core runs the steps above as rounds of its job loop (`packages/core/src/app/job-loop.ts`): a round every 2 s (setting), five times slower while less than a fifth of the API budget is left, not before the budget's reset once it is used up, and not before the time GitHub asked to wait after refusing a request. Rounds never overlap. Each round:

1. **Asks whether Docker answers.** On its first answer after the app started, it removes the leftovers of an earlier run, keeps the job containers that still run and follows their jobs as its own, and only then prepares the images. While Docker does not answer, every gate is offline and no job starts. A runner waiting for its container to exit asks again once Docker answers, and its job then ends as usual.
2. **Polls every repo at once.** A repo whose poll fails keeps its last answer for the capacity count, but no runner starts there; the error is reported once until it changes.
3. **Notes which job each runner took**, from the runner name of the running jobs.
4. **Cancels untrusted runs** and writes each of their queued jobs to the history once (on GitHub, fork PR, cancelled). A re-run of such a run has new jobs and is cancelled again. In a repo with an untrusted queued job it also stops, without a grace period, every runner that has not taken a job, before it can take that one; a runner still starting there is stopped as soon as its container runs. A runner that took an untrusted job between two polls is stopped at once, its run cancelled and the event reported; its job's history row says it ran on the Mac and was cancelled.
5. **Stops the extra runners** after their 60 s grace.
6. **Starts a runner per job the queue rule picks**, in repos whose poll worked.
7. **Brings each gate online or offline** as the capacity rules say, and again whenever a container starts or a job ends. A gate that failed to start or crashed is tried again after a minute.
8. **Follows the jobs that went to GitHub instead of the Mac**, from the same poll: it lists every job of the runs it reads, also those on `ubuntu-latest` (see below).
9. **Housekeeping:** every 10 s it stops a job whose folder has grown over its limit (setting, 1 GB); it tries again to remove a container whose removal failed; once an hour it deletes the logs older than the setting and the history forgets them.

Each runner then follows its job in the background. It copies the job's page into `logs/<container name>.log` (capped by a setting, 100 MB), with the page named by the "Job ID" line of the runner's trace, waits for the container to exit, removes it with its folder, frees its slot, and writes the history row. The result, start and end come from GitHub's job, asked again for up to about 10 s until GitHub shows it completed; when GitHub gives no answer about a job the poll showed with the runner, the job gets no history row and the app reports it. The wait counts from when the app first saw the job queued, because GitHub's `created_at` of a job that needs another one is the start of its run. Which job a runner ran comes from the poll that showed the job with the runner's name, or, for a job that ended between two polls, from GitHub's details of the jobs of its repo seen since the poll that led to the runner's start (at most 10). A runner that took no job has its registration deleted and gets no history row. A start that fails deletes what it made, the registration and the folder, and the job waits for the next round.

**Jobs sent to GitHub.** `pick-runner` decides on GitHub, so the app learns about a job it sent to `ubuntu-latest` only from the runs it polls. When a poll first shows such a job, the app decides once whether to record it: the job is not one a Backyard runner can take, its run is trusted (a fork's job goes to GitHub whatever the Mac does), no job of its run was drained on quit (those have their row already), it has not ended yet (it may have been recorded before a restart), its workflow and job name ran on the Mac before (read from the history, so it survives a restart), and the repo's gate was not online when the poll answered. GitHub does not say which jobs took their `runs-on` from the pick job, so the last but one condition stands for it: it leaves out the pick job and jobs that always run on GitHub. Why the gate was not online gives the reason: `mac-full` when the capacity rules took it offline, `mac-offline` for any other (Backyard or the repo paused, Docker gone, the gate not online yet after the app started, or failed). A gate the rules want online again keeps the reason it went offline for until it is online, because the pick job checked it a few seconds before the app saw the job. The job's row is written once it ends: from the poll, when it ends while its run goes on, at no extra cost, or else, once its run has left the poll, from one `GET …/actions/jobs/{job_id}`, asked again in the next rounds, at most 5 rounds in a row (GitHub's lists of runs can leave a run out for a moment), before the app reports it and leaves the job without a row. The row's result, start and end come from GitHub; its wait counts from when the app first saw it.

When the app quits, the loop ends after the round in flight. A runner start in flight finishes its step and then undoes itself, the log copies are closed and the gates stop. Job containers that run stay: the next start adopts them, and their log copy starts again from the job's page, which the runner keeps until the job ends. With drain on quit on, the jobs still waiting for the Mac then go to GitHub (see ["Quitting, sleep and draining"](app.md#quitting-sleep-and-draining)).

Tried at the Mac (#26): three jobs of one run of `philfreshman/backyard-test`, with at most 2 jobs at a time, ran in two containers while the third waited in GitHub's queue with the gate offline; when the two ended, the gate came back online and the third ran in a third container. All three logs and history rows were written, and no container or registration was left after the quit (the repo's cache volume and the runner's externals volume stay, as they should).
