# Coding standards

Rules for reviewing a pull request in this repo. They come from the findings that came up again and again in the milestone 2 and 4 reviews. [CLAUDE.md](CLAUDE.md) holds the commands, the gates and the other rules; this file holds only what a reviewer checks on top of them.

## Doc consistency

The design docs in `docs/` state many design facts in more than one place, often in more than one file. The index in [docs/overview.md](docs/overview.md#index) names the file that holds each section.

- When a pull request changes a design statement, every other place in the docs in `docs/` that states it changes in the same pull request. Look at least in Parts and Repo layout (`overview.md`), Capacity settings and the Settings list under Main window (`app.md`), Storage (`storage.md`), `security.md`, `known-limitations.md` and `decisions.md`.
- A Decisions row and the section it points to say the same thing.
- Every note that something is not tried yet, untested or needs Philip links the issue that tracks it. A pull request that adds such a note without an issue adds the point to the milestone's "needs Philip" issue (#76 for milestone 4), or opens one.

## What a job can reach on the Mac

A job is untrusted code. For anything a job can write, name or reach, check:

- **Labels a workflow can name**, including in a fork pull request. A workflow can ask for any label; only the trust rule decides whether the job may run on the Mac.
- **Folders or volumes shared** with the Mac or between repos: planted code that something else runs later, symlinks (a symlinked parent folder too), FIFOs and hard links.
- **Process lifecycle**: signals are passed on to children, no orphans are left when the parent dies, and a stored PID can belong to another process by the time it is used.
- **Resource limits**: disk, open files, line length, page count. A job can make any of them as large as it likes.
- **Self-updates** (of the runner, an image or a tool) that undo a safety change.

## Lifecycle and concurrency

For all code, TypeScript as much as shell. Every milestone 4 review found bugs of this kind, on the failure path or when two calls overlap; the success path was fine. For everything a change creates, waits for or calls more than once, check:

- **Cleanup on every failure path.** Anything created (runners, tokens, containers, volumes, networks, processes, temp files) is removed when a later step fails too, not only after success: in shell in an `EXIT` trap, in TypeScript in a `finally` or a `catch` that removes and rethrows. A failing cleanup reports the original error, not its own.
- **Every wait has a time limit** and stops as soon as the thing it waits for has died. Quitting the app is a wait too.
- **Signals** are passed on to child processes.
- **Overlapping calls on one thing.** Two calls on the same file, gate or container can arrive at once: two saves, a load during a save, a stop or remove during a start, an update while a gate runs. They run one after the other in the order they were made, or the code shows why the overlap is safe. A stop that arrives during a start is honoured once the step in flight ends.
- **Each write has its own temp file** in the target's folder, then a rename. A shared name such as `<file>.new` lets two writes clash.
- **Streams**: reading a job's output keeps up with Docker without buffering everything (backpressure), and stopping early closes the connection.
- **Folders hold files the code did not make.** Finder puts `.DS_Store` in any folder it opens, and a crash leaves half-finished work behind. Code that lists or cleans a folder skips what is not its own and copes with leftovers.
- **Tests wait on the clock** with a time limit, never on a count of event-loop turns, and tests with real processes or containers leave none running.

## Shell robustness

Milestone 3's `pick-runner` is shell, and it must never fail the calling workflow. On top of "Lifecycle and concurrency", for every shell script:

- Under `set -o pipefail`, no `| head` or `| grep -q` after a command that keeps writing: the reader stops early, the writer gets SIGPIPE and the pipeline fails with exit 141.
- A check that something "must be refused" requires the exact refusal status (for example 403 or 404), not just any failure.
