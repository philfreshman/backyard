<p align="center">
  <img src="apps/desktop/build/icon.png" width="128" height="128" alt="Backyard icon">
</p>

<h1 align="center">Backyard</h1>

<p align="center">
  <strong>Your GitHub Actions jobs, on your own Mac.</strong><br>
  Jobs run on the Mac when it is free, and on GitHub's runners when it is not.
</p>

<p align="center">
  <a href="docs/overview.md">Docs</a> ·
  <a href="actions/pick-runner/README.md">pick-runner action</a> ·
  <a href="CONTRIBUTING.md">Contributing</a>
</p>

> [!WARNING]
> **⚠️ Work in progress.** Backyard is still being built, for my own repos and my own Mac first. There is no release yet, setup is manual, and anything may change.

## Why Backyard

- **Uses the Mac you already have.** GitHub-hosted runners are slow, and the Mac sits idle while you wait for them.
- **Falls back by itself.** When the Mac is asleep, offline or full, new jobs go to GitHub.
- **A fresh container for every job.** Each job runs in its own Docker container, deleted afterwards.
- **Forks stay out.** Pull requests from forks are sent to GitHub, not to the Mac.

## How it works

1. A workflow starts with a short job on GitHub that uses the `pick-runner` action.
2. The action checks whether the Mac accepts work, and answers with the runner to use: `backyard` or `ubuntu-latest`.
3. If the answer is `backyard`, the app on the Mac runs the job in a fresh container and shows its log live.

| Part | What it does |
|:--|:--|
| [Desktop app](docs/app.md) | Runs the jobs and shows them, with live logs, history, repos and settings. Electron, TypeScript and React |
| `backyard` CLI | Controls the running app from the terminal |
| [`pick-runner`](actions/pick-runner/README.md) | The GitHub Action that decides "Mac or GitHub" |
| [Docker images](docs/docker.md) | The image each job runs in, and rootless Docker for jobs that need Docker themselves |

Read [Security](docs/security.md) and [Known limitations](docs/known-limitations.md) before you point it at a repo.

## Development

Needs a Mac with Docker (tested with [OrbStack](https://orbstack.dev)), [Bun](https://bun.sh) and the Node version in `.nvmrc`.

```bash
bun install
```

```bash
bun run app:check
```

`app:check` starts the app on an empty scratch folder, talks to it and quits it, so no job runs. Setup, the other commands, branches and releases are covered in [CONTRIBUTING.md](CONTRIBUTING.md), and the design starts at [docs/overview.md](docs/overview.md).
