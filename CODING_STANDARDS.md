# Coding standards

Rules for reviewing a pull request in this repo. They come from the findings that came up again and again in the milestone 2 reviews. [AGENTS.md](AGENTS.md) holds the commands, the gates and the other rules; this file holds only what a reviewer checks on top of them.

## Doc consistency

[docs/overview.md](docs/overview.md) states many design facts in more than one place.

- When a pull request changes a design statement, every other place in the overview that states it changes in the same pull request. Look at least in Parts, Repo layout, Capacity settings, the Settings list under Main window, Storage, Security, Known limitations and Decisions.
- A Decisions row and the section it points to say the same thing.
- A "needs Philip" note keeps its link to the issue that tracks it.

## What a job can reach on the Mac

A job is untrusted code. For anything a job can write, name or reach, check:

- **Labels a workflow can name**, including in a fork pull request. A workflow can ask for any label; only the trust rule decides whether the job may run on the Mac.
- **Folders or volumes shared** with the Mac or between repos: planted code that something else runs later, symlinks (a symlinked parent folder too), FIFOs and hard links.
- **Process lifecycle**: signals are passed on to children, no orphans are left when the parent dies, and a stored PID can belong to another process by the time it is used.
- **Resource limits**: disk, open files, line length, page count. A job can make any of them as large as it likes.
- **Self-updates** (of the runner, an image or a tool) that undo a safety change.

## Shell robustness

Milestone 3's `pick-runner` is shell, and it must never fail the calling workflow. For every shell script:

- Anything created on GitHub or in Docker (runners, tokens, containers, volumes, networks) is removed in an `EXIT` trap.
- Every wait has a time limit and stops as soon as the thing it waits for has died.
- Signals are passed on to child processes.
- Under `set -o pipefail`, no `| head` or `| grep -q` after a command that keeps writing: the reader stops early, the writer gets SIGPIPE and the pipeline fails with exit 141.
- A check that something "must be refused" requires the exact refusal status (for example 403 or 404), not just any failure.
