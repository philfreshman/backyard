# Contributing to Backyard

This page takes you from a fresh clone to an open pull request. The full reference is [CLAUDE.md](CLAUDE.md): it is written for Claude Code, but every command and rule in it applies to people too. The design, and the reasons behind it, are in [docs/overview.md](docs/overview.md).

Read ["Rules that are easy to break"](CLAUDE.md#rules-that-are-easy-to-break) before your first change. The repo is public, and Backyard runs jobs on a real Mac, so some mistakes leak secrets or let untrusted code onto that Mac.

## Setup

You need [Bun](https://bun.sh), at the version in `packageManager` in `package.json`. Nothing else for the TypeScript code. Changes to workflows or actions also need actionlint, shellcheck and [uv](https://docs.astral.sh/uv/); see the end of ["Commands"](CLAUDE.md#commands).

```bash
git clone https://github.com/philfreshman/backyard.git
cd backyard
bun install
```

`bun install` installs the exact versions in `bun.lock` and sets up the pre-commit hook. There is nothing to start yet: the app and the CLI arrive in later milestones.

## Everyday commands

```bash
bun run test           # unit tests
bun run typecheck      # TypeScript over every package
bun run lint           # lint; `bun run lint:fix` applies the safe fixes
bun run format         # rewrites files in place; `bun run format:check` only checks
```

The full list, with fallow, jscpd and the workflow checks, is in ["Commands"](CLAUDE.md#commands).

## The checks your change goes through

Two gates check every change:

1. **The pre-commit hook**, on your machine. It runs the same code checks as CI and stops the commit when one fails.
2. **CI**, on every pull request. It runs those checks again and adds checks for commit messages, branch names and the workflow files, and a run of the `pick-runner` action. Its "All checks passed" job must be green before a pull request is merged.

If the hook stops your commit, fix the finding rather than skipping the hook. ["Gates"](CLAUDE.md#gates) says what each step checks.

## Branches and commits

- Branch off the latest `development` and name the branch `<type>/<short-description>`, for example `feat/pick-runner` or `fix/queue-order`. ["Gates"](CLAUDE.md#gates) lists the allowed types.
- Write [Conventional Commits](https://www.conventionalcommits.org/): `<type>(<optional scope>): <description>`, for example `fix(core): count a paused slot as busy`.

| Type | Use it for |
|:--|:--|
| `feat` | A new feature |
| `fix` | A bug fix |
| `docs` | Documentation only |
| `style` | Formatting, no change in meaning |
| `refactor` | A code change that neither fixes a bug nor adds a feature |
| `perf` | A speed-up |
| `test` | Adding or correcting tests |
| `build` | The build, the workspace or dependencies |
| `ci` | Workflows and CI configuration |
| `chore` | Anything else that does not touch source or tests |
| `revert` | Undoing an earlier commit |

The release version will be worked out from these types (issue #17), so a wrong type ends up in the wrong place in the release notes.

## Pull requests

1. Open the pull request into `development`, never into `main`.
2. Say what the change does and why, and link the issue it closes.
3. If the change alters a decision in the design, update [docs/overview.md](docs/overview.md) in the same pull request.
4. Wait for "All checks passed" to go green.

`main` only receives release pull requests from `development`. Renovate opens and merges its own dependency pull requests (see ["Renovate and pinned tool versions"](CLAUDE.md#renovate-and-pinned-tool-versions)).
