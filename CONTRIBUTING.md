# Contributing to Backyard

This page takes you from a fresh clone to an open pull request. The full reference is [CLAUDE.md](CLAUDE.md): it is written for Claude Code, but every command and rule in it applies to people too. The design, and the reasons behind it, are in `docs/`, starting at [docs/overview.md](docs/overview.md).

Read ["Rules that are easy to break"](CLAUDE.md#rules-that-are-easy-to-break) before your first change. The repo is public, and Backyard runs jobs on a real Mac, so some mistakes leak secrets or let untrusted code onto that Mac.

## Setup

You need [Bun](https://bun.sh), at the version in `packageManager` in `package.json`, and Node at the version in `.nvmrc` (`nvm install` reads it). The window's Playwright tests also need Playwright's headless Chromium: run `bunx playwright install --only-shell chromium` in `apps/desktop` once, and again after an update of Playwright. Changes to workflows or actions also need actionlint, shellcheck and [uv](https://docs.astral.sh/uv/); see the end of ["Commands"](CLAUDE.md#commands).

```bash
git clone https://github.com/philfreshman/backyard.git
cd backyard
nvm install
bun install
```

`bun install` installs the exact versions in `bun.lock` and sets up the pre-commit hook. `bun run app:dev` starts the desktop app from source, with its window, and runs the jobs of the repos in its data folder (see "Commands" in CLAUDE.md). `bun run app:check` starts it on a scratch data folder, talks to it and quits it, to check that it works. `bun run app:install` builds Backyard.app and installs it in /Applications. `bun run cli:install` installs the `backyard` CLI, which talks to the running app.

## Everyday commands

```bash
bun run test           # unit tests
bun run test:e2e       # the window's Playwright tests, in Chromium; the pre-commit hook skips them
bun run typecheck      # TypeScript over every package
bun run lint           # lint; `bun run lint:fix` applies the safe fixes
bun run format         # rewrites files in place; `bun run format:check` only checks
```

The full list, with fallow and the workflow checks, is in ["Commands"](CLAUDE.md#commands).

## The checks your change goes through

Two gates check every change:

1. **The pre-commit hook**, on your machine. It runs the same code checks as CI, except the window's Playwright tests, and stops the commit when one fails. Run `bun run test:e2e` yourself when you change the window.
2. **CI**, on every pull request. It runs those checks again and adds checks for commit messages, branch names and the workflow files, a run of the `pick-runner` action, and a build and smoke test of each image the pull request changes. Its "All checks passed" job must be green before a pull request is merged.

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

The release version is worked out from these types (see "Releases" below), so a wrong type gives the wrong version or puts the change in the wrong place in the release notes.

## Pull requests

1. Open the pull request into `development`, never into `main`.
2. Say what the change does and why, and link the issue it closes.
3. If the change alters a decision in the design, update the design docs in `docs/` in the same pull request; the index in [docs/overview.md](docs/overview.md#index) names the file that holds each section.
4. Wait for "All checks passed" to go green.

`main` only receives release pull requests from `development`. Renovate opens and merges its own dependency pull requests (see ["Renovate and pinned tool versions"](CLAUDE.md#renovate-and-pinned-tool-versions)).

## Releases

Releases are for the `pick-runner` action. Other repos use it as `@v0`, so a change reaches them only when it is released, and a breaking change never reaches them unasked. The design is in "Versions and releases" in [docs/releases-and-tooling.md](docs/releases-and-tooling.md#versions-and-releases).

A release starts when a release pull request from `development` is merged into `main`. `.github/workflows/release.yml` then runs semantic-release, which reads the commits since the last tag:

| Commits since the last release | Release |
|:--|:--|
| Only `docs`, `ci`, `test`, `build`, `chore`, `refactor` or `style` | None |
| At least one `fix` or `perf`, or a revert whose body says "This reverts commit …" (git and GitHub write that body; a `revert:` commit without it releases nothing) | Patch: `v0.1.0` → `v0.1.1` |
| At least one `feat` | Minor: `v0.1.0` → `v0.2.0` |
| A `!` after the type (`feat!:`) or a `BREAKING CHANGE:` footer | Major: `v0.2.0` → `v1.0.0` |

semantic-release pushes the new tag, writes a GitHub release with the notes, and then moves the major tag: `v0.1.1` moves `v0` to it, while `v1.0.0` creates `v1` and leaves `v0` on the last `v0` release.

The first release is `v0.1.0`: the action works, but the app is still being built. semantic-release would make `v1.0.0` of a first release, so a `v0.0.0` tag on the repo's first commit gives it a version to count from. That tag is pushed once, by hand, before the first release pull request is merged:

```bash
git tag v0.0.0 "$(git rev-list --max-parents=0 origin/development)"
git push origin refs/tags/v0.0.0
```

Every commit in the repo counts, not only the action's: a breaking change to the app or core would make the action's next version `v1.0.0` too, and the repos on `@v0` would stop getting fixes. So mark a commit breaking only when it breaks the action for the repos that use it; the app has no releases of its own.

### Steps for a release

1. **Try the new version in fundo and diffpack first (the canaries).** The new tag only exists after the merge, so they try the exact commit instead: the head of `development`, by its full SHA (`git rev-parse origin/development`). In each of them, on a branch, point the pick job at it, push and open a pull request there:

   ```yaml
   uses: philfreshman/backyard/actions/pick-runner@<full SHA of development>
   ```

   Check that the pick job answers what you expect (its step summary says the runner and why) and that the jobs it routes pass. If something is wrong, fix it in Backyard first and try again with the new SHA in both. Close both pull requests afterwards without merging them. This way `v0` only ever moves to versions fundo and diffpack have used. Until diffpack uses the action (#88), fundo is the only canary.
2. **Open the release pull request** from `development` into `main` (`gh pr create --base main --head development`), with no new commits on `development` since the SHA the canaries tried. Its commit list shows what the release holds.
3. **Merge it with a merge commit** once "All checks passed" is green, pinned to the SHA the canaries tried: `gh pr merge <number> --merge --match-head-commit <full SHA the canaries tried>`. Renovate merges into `development` by itself, so a commit the canaries never ran can arrive in the meantime; GitHub then refuses the merge, and you go back to step 1. Keep GitHub's merge message: a `[skip ci]` in it stops the Release workflow, and nothing is released. The release tag points at that merge commit, which holds the same files as the commit the canaries tried.
4. **Check the result:** the "Release" workflow run is green, the release is on the releases page, and the new tag and the major tag point at the same commit (`git fetch --tags --force && git rev-parse v0 v0.1.1`).

If the "Move the major tag" step fails after the release tag was pushed, running the workflow again does not help: semantic-release sees no new commits and releases nothing, so the step is skipped. Move the tag from your machine instead, with your own gh login. It needs the `workflow` scope (`gh auth status` lists the scopes, `gh auth refresh -s workflow` adds it): GitHub can refuse a token without it to move a tag across changes to `.github/workflows/`, and most releases hold such changes, because Renovate updates the pinned actions there.

```bash
git fetch --tags --force
RELEASE_TAG=v0.1.1 RELEASE_SHA="$(git rev-parse 'v0.1.1^{commit}')" \
  GITHUB_REPOSITORY=philfreshman/backyard bash scripts/release/move-major-tag.sh
```
