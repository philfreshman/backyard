# Backyard — project overview

Status (2026-12-11): the `pick-runner` action is built, with its first release (`v0.1.0`) still to come, and both images are published. The app is being built (milestone 4): its adapters and the job loop are done, and the desktop app runs core, with a window that so far shows only core's state (milestone 5): it polls GitHub, runs each waiting job in a fresh container and starts and stops the gates, and it serves the control socket that the `backyard` CLI uses to add repos, pause them and store tokens.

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
| Docker-in-Docker image | Rootless Docker, one container next to each job of a repo with Docker access (see ["Docker"](docker.md#docker)), published to GitHub's container registry |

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

## Index

The design is split into one file per area in `docs/`, so an issue usually needs one or two of them. The list names every section of the design and the file that holds it, so a reference such as `overview, "Security"` leads there in one step.

- **This file:** Goal, Parts, Repo layout, Why the repo is public, [Future considerations](#future-considerations), [To verify before building](#to-verify-before-building) (where each spike answer went) and [Roadmap](#roadmap).
- **[job-flow.md](job-flow.md), how a job reaches the Mac:** [Pick-runner](job-flow.md#pick-runner), [Gate runners: the "Mac accepts work" signal](job-flow.md#gate-runners-the-mac-accepts-work-signal), [One fresh container per job](job-flow.md#one-fresh-container-per-job), [The job loop](job-flow.md#the-job-loop).
- **[docker.md](docker.md), Docker and the job image:** [Docker](docker.md#docker), [The job image](docker.md#the-job-image).
- **[app.md](app.md), the Backyard app:** [Structure](app.md#structure), [Zones inside core](app.md#zones-inside-core), [Window stack](app.md#window-stack), [Build and install](app.md#build-and-install), [Capacity settings](app.md#capacity-settings), [Quitting, sleep and draining](app.md#quitting-sleep-and-draining), [Look](app.md#look), [Main window](app.md#main-window), [Menu bar icon (optional)](app.md#menu-bar-icon-optional), [Testing](app.md#testing).
- **[control-socket.md](control-socket.md):** The control socket, how the CLI talks to the app.
- **[storage.md](storage.md), data and storage:** [Where the data comes from](storage.md#where-the-data-comes-from), [Storage](storage.md#storage).
- **[github-access.md](github-access.md):** GitHub access, [Calls the app makes](github-access.md#calls-the-app-makes), [Token setup](github-access.md#token-setup).
- **[releases-and-tooling.md](releases-and-tooling.md):** [Versions and releases](releases-and-tooling.md#versions-and-releases), [Repo tooling](releases-and-tooling.md#repo-tooling).
- **[security.md](security.md):** Security.
- **[known-limitations.md](known-limitations.md):** Known limitations.
- **[decisions.md](decisions.md):** Decisions, every choice with its alternatives.
- **[spikes.md](spikes.md):** the measurements behind milestone 2's answers.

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

1. Gate runners (#9): ["Gate runners"](job-flow.md#gate-runners-the-mac-accepts-work-signal). Still open: the offline time after Mac sleep and network loss (#76).
2. Job container start (#8): ["One fresh container per job"](job-flow.md#one-fresh-container-per-job).
3. The core loop and job times (#10): ["One fresh container per job"](job-flow.md#one-fresh-container-per-job) and ["The job image"](docker.md#the-job-image).
4. Live logs (#11): ["Where the data comes from"](storage.md#where-the-data-comes-from).
5. Docker access (#12): ["Docker"](docker.md#docker).
6. Token permissions (#13): ["GitHub access"](github-access.md).
7. Docker tool licenses (#13): ["Docker"](docker.md#docker).
8. GitHub's fee for self-hosted runners (#13): ["Known limitations"](known-limitations.md).
9. The job history database (#13): ["Storage"](storage.md#storage).

## Roadmap

1. **Repo setup:** bun workspace, tooling (Vite+, fallow, husky, actionlint, zizmor), CI with "All checks passed", branch-name check, Renovate, CLAUDE.md.
2. **Spike:** answer "To verify" points 1–9, build the first job image.
3. **`pick-runner` action and job image publishing:** action with tests, first release (`v0.1.0`), image published to GHCR, and the rootless Docker-in-Docker image for Docker access next to it (#52).
4. **Core and CLI:** add repos, gate runners, polling with the trust check of waiting jobs (a test for each event type, see ["Security"](security.md)), container per job, stopping extra waiting runners, capacity rules, history. Then switch the first two users to the action: fundo, retiring its old `fundo-mac` runner (the old runner keeps working until then, because the action only sees Backyard's gates), and diffpack, which is public and so waits for the end-to-end fork check (see ["Security"](security.md)).
5. **Electron app:** main window with jobs, live logs, history, repos and settings; drain on quit, keep awake.
6. **Menu bar icon (optional):** status summary and quick actions.
7. **Later:** items from "Future considerations".
