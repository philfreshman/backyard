# CLAUDE.md

The guide for Claude Code in this repo: the commands, the gates, the rules that are easy to break and the git workflow. The design and the reasons behind it are in `docs/`, starting at [docs/overview.md](docs/overview.md).

[CONTRIBUTING.md](CONTRIBUTING.md) is the short start for people.

## What Backyard is

Backyard runs the GitHub Actions jobs of my repositories on my Mac (M3 Pro) when it is free, and lets them fall back to GitHub-hosted runners when it is not. GitHub-hosted runners are slow, and the Mac is idle while I wait for them.

It has four parts:

- **Backyard app**: an Electron desktop app (TypeScript, React) that runs each job in a fresh Docker container, plus a `backyard` CLI.
- **`pick-runner` action**: a composite GitHub Action other repos use to send their jobs to the Mac or to GitHub (`philfreshman/backyard/actions/pick-runner@v0`).
- **Job image**: the Docker image each job runs in, published to `ghcr.io/philfreshman/backyard-runner`.
- **Docker-in-Docker image**: rootless Docker that the app starts next to each job of a repo with Docker access, published to `ghcr.io/philfreshman/backyard-dind-rootless`.

**Status:** the repo tooling, the `pick-runner` action (first release still to come) and both images are done. The app is being built (milestone 4): the desktop app runs core without a window, whose job loop polls GitHub, runs each waiting job in a fresh container and starts and stops the gates, and it serves the control socket the `backyard` CLI uses. Work follows the milestones on GitHub.

## Working with me

- I am a web developer (TypeScript, React, bun, Vite). I don't know Swift. Prefer stacks I can read and maintain.
- Plain, direct language. Explain a technical term briefly when you need one.
- When several decisions need my input, ask them one at a time as clickable choices, recommended option first. Then write the results into the design docs in `docs/` once.
- Docker on the Mac is OrbStack.

## Where to look first

- **The design docs in `docs/`** are the source of truth, one file per area: how a job reaches the Mac, the app, storage, security, every decision with its alternatives. [docs/overview.md](docs/overview.md) is the entry point; its index names the file that holds each section. Read the index, then only the files and sections an issue names. When a decision changes, update the docs in the same PR.
- **[CODING_STANDARDS.md](CODING_STANDARDS.md)** is what reviewers check a pull request against: doc consistency, what a job can reach on the Mac, lifecycle and concurrency, and shell robustness. Read it before writing code too.
- **GitHub milestones 1–6** follow the roadmap at the end of the overview. Each milestone has a parent issue with the order of its sub-issues and the rules that apply to all of them. Read the parent before a sub-issue.
- **Mockups** of the app: linked in `docs/app.md` under "Look" (private to me; ask for screenshots if you cannot open them).

## Related repos (all in `~/Projects`)

| Repo | Why it matters here |
|:--|:--|
| `fundo` | Prior art: its `.github/workflows/test.yml` pick job, `scripts/setup-ci-runner.sh`, the `fundo-mac` runner and the `RUNNER_STATUS_TOKEN` secret. First real user of Backyard, with diffpack, and a canary for new action versions |
| `diff/diffpack` | The model for repo tooling (`package.json` scripts, `.husky/pre-commit`, `ci.yml`, `renovate.json`, `.releaserc.json`) and for how issues are written (parent issue + lettered sub-issues). First real user of Backyard, with fundo, and a canary for new action versions; public, so its switch to the action (#88) waits for the end-to-end fork check |
| `nightbar` | Plain-CSS styling approach; shares the Saturday Renovate slot with Backyard |

## Commands

Run from the repo root; each covers every workspace package. They need the Node major in `.nvmrc` (the Node inside Electron); a shell may start on Node 18, where `vp` fails with a `styleText` error, so put Node 24 from `~/.nvm/versions/node/` first on `PATH`.

| Command | What it does |
|:--|:--|
| `bun install` | Install dependencies (exact pins and a 14-day minimum release age; see `bunfig.toml`) |
| `bun run typecheck` | `tsc --build` over every package and the root config files |
| `bun run lint` / `lint:fix` | Type-aware oxlint through `vp lint` |
| `bun run format` / `format:check` | oxfmt through `vp fmt` |
| `bun run test` | Vitest through `vp test`, one project per folder in `projects` in `vite.config.ts` |
| `bun run fallow` | Full fallow run: dead code, duplication, complexity and the zone boundaries (config: `.fallowrc.jsonc`) |
| `bun run fallow:audit --base <ref>` | fallow on the changes since `<ref>`; fails only on findings the change introduces. The hook uses `--base "$(git merge-base origin/development HEAD)"`. Without `--base`, a pushed branch is compared with its own upstream, and the audit checks nothing |
| `bun run test <path>` | One test file, or one project's folder such as `actions/pick-runner`. A folder that holds several projects, like `actions/`, matches nothing and exits 1 |
| `bun run test:e2e` | The window's Playwright tests (`apps/desktop/e2e/`): builds the window with the preload's API over a binding to the real core on in-memory adapters, which runs in the tests' process, serves it on port 5179 and runs the tests in headless Chromium. Install that Chromium once with `bunx playwright install --only-shell chromium` in `apps/desktop`. Arguments go to Playwright, for example `bun run test:e2e sidebar` or `--ui`. A server already on the port stops the run instead of being tested: check with `lsof -ti:5179 -sTCP:LISTEN` |
| `bunx fallow guard <file>` | The zone a file belongs to, what it may import and which calls it may not make. Run it before editing a file in core |
| `bunx fallow list --boundaries` | Every zone, its import rule and how many files it holds |
| `bun run app:dev` | Runs the desktop app from source (electron-vite), with core's events in the console. Set `BACKYARD_DATA_FOLDER` to the absolute path of a scratch folder whose `repos.json` lists only repos whose test jobs may run on the Mac (see "Rules that are easy to break"), usually `philfreshman/backyard-test`: the job loop runs the jobs of every repo listed there on the Mac. It finds OrbStack's Docker by itself; `DOCKER_HOST` overrides it (see `docs/known-limitations.md`). To check that the running app works, use `bun run app:check` instead |
| `bun run app:install` | Builds `Backyard.app` (electron-vite, then electron-builder, signed with the Developer ID Application certificate in the keychain, or ad hoc when there is none) and copies it to `/Applications`, or to `BACKYARD_APPS_DIR`. Refuses while the installed app runs. The installed app uses the real data folder, `~/Library/Application Support/backyard`; macOS asks once for its keychain item after the first install signed with the Developer ID, and after every ad-hoc install |
| `bun run cli:install` | Compiles the `backyard` CLI into one file and installs it in `~/.local/bin` (or `BACKYARD_BIN_DIR`). It talks to the app running on the same data folder, so set `BACKYARD_DATA_FOLDER` as for `app:dev` |
| `bun run app:check` | Starts the app on a scratch data folder with no repo, sends `status` and `list-jobs` over the control socket, quits it with SIGTERM and checks that it cleaned up; exits non-zero naming the step that failed. `--keep`, then `--data-folder <path>`, reuses the folder, so core starts in a second instead of 30 s or more |

Check workflow and action changes locally before pushing. These tools are not npm packages: install actionlint and shellcheck yourself (for example with Homebrew, which installs the latest actionlint; when a finding differs from CI, match `ACTIONLINT_VERSION` in `ci.yml`), and [uv](https://docs.astral.sh/uv/) for `uvx`. The `sed` part reads the version CI uses, so the command never goes stale.

```bash
# Every workflow, with shellcheck over their `run:` scripts
actionlint

# Every tracked .sh file, as CI runs it
git ls-files -z -- '*.sh' | xargs -0 -r shellcheck

# zizmor at ZIZMOR_VERSION from ci.yml; the token turns on its online checks
GH_TOKEN=$(gh auth token) uvx zizmor@"$(sed -n 's/^ *ZIZMOR_VERSION: //p' .github/workflows/ci.yml)" .

# After changing renovate.json: validate it with RENOVATE_VERSION from renovate.yml
bunx --package renovate@"$(sed -n 's/^ *RENOVATE_VERSION: //p' .github/workflows/renovate.yml)" renovate-config-validator --strict
```

## Gates

`bun install` sets up a husky pre-commit hook (`.husky/pre-commit`). It runs typecheck, lint, format check and tests, then `fallow audit` against the commit where the branch left `development`, and stops the commit when any step fails or the audit verdict is not `pass`. It checks the working tree, not only the staged files, so CI is the backstop. Fix the finding; don't skip the hook with `--no-verify`. The hook leaves out the window's Playwright tests: they need a Chromium that `bun install` does not bring, and a server on a fixed port, so two checkouts committing at once would fail each other's hook. The window's unit tests in happy-dom run in the hook; run `bun run test:e2e` yourself when you change the window.

CI (`.github/workflows/ci.yml`) runs on every pull request into `development` or `main` and every push to them. Both run the hook's typecheck, lint, format check and tests, the window's Playwright tests in Chromium (`bun run test:e2e`; the hook skips them), and the Docker adapter's integration tests and the contract tests of its fakes against real Docker on GitHub's arm64 runner (`BACKYARD_DOCKER_TESTS=1`; the hook runs the contract tests on the fakes only). Both run the full fallow run, so a fallow update or config change that makes existing code a finding fails its pull request. A pull request also gets the fallow audit of its changes, the commit-message check and the branch-name check (`<type>/<kebab-case>` with type feat, fix, chore, update, docs, refactor, build, test or ci; `main` only takes `development`), and a pull request that changes an image builds it for arm64 and runs its `images/<name>/smoke-test.sh` (`build-image.yml`; `publish-images.yml` pushes it after the merge, see `docs/releases-and-tooling.md`). Both also run actionlint, shellcheck over every tracked `.sh` file and zizmor, and run `actions/pick-runner` the way other repos call it: without a token it must answer `ubuntu-latest`, and a second job puts that answer in `runs-on`. CI's "All checks passed" job is the only required check. Two rulesets in the repo settings protect the branches: `development` and `main` take changes only through a pull request whose "All checks passed" is green, and cannot be force-pushed or deleted; `main` also takes only merge commits, so it shares its history with `development`. Nobody can bypass them, including the repo admin.

actionlint does not look inside `action.yml`: composite actions (notably `actions/pick-runner`) keep their shell logic in `.sh` files so shellcheck covers it, and their `run:` steps stay one-line calls. A zizmor or actionlint finding is fixed, or ignored on its line with a comment saying why; never ignored for a whole file or rule.

**fallow counts a renamed function or type as new.** A rename commit can fail the audit gate for complexity or dead code that was already there. Run `bun run fallow:audit --base "$(git merge-base origin/development HEAD)"` before a rename and fix real findings in a separate commit before it.

**The hook audits each commit, not only the finished branch.** An export that nothing uses yet fails it as dead code, so add an export in the commit that first uses it.

## Rules that are easy to break

- **The repo is public.** No secrets in any file, workflow, issue or example. Secrets live in the repos that use Backyard.
- **Backyard's own CI never runs on the Mac.** Every job in `.github/workflows/` uses a GitHub-hosted runner.
- **Untrusted events never reach the Mac.** Fork pull requests always go to GitHub. Any change to `pick-runner`'s trust rule needs a test for each event type.
- **`pick-runner` never fails the calling workflow.** On a missing token, an API error or a timeout it answers `ubuntu-latest`.
- **Zones in `packages/core/src`**, enforced by fallow (`.fallowrc.jsonc`): `rules` imports nothing outside `rules`; `adapters` may import `rules`; `app` may import both. `rules` may not call the file system, child processes, the network, `process`, timers, the clock or randomness (fallow sees calls, not property reads like `process.env`). `apps/desktop` and `apps/cli` import only core's public entry, `packages/core/src/index.ts`; their test files (`*.test.ts(x)`, the shared `fake-api.ts` and `apps/desktop/e2e/`) may also import core's test-support entry, `packages/core/src/testing.ts` (`@backyard/core/testing`), the real core on in-memory adapters. The tests in `actions/` form their own zone and import nothing from the rest of the repo. Every source file must belong to a zone, so a new folder in core or a new app needs one.
- **Adapters are passed in, never reached globally**, so tests use fakes (like diffpack's injected `Fetcher`).
- **core uses Node APIs only**, no `Bun.*`. It runs in Electron's main process. Bun stays the package manager and script runner.
- **Pin exact versions**: dependencies, and actions by commit SHA with a `# vX.Y.Z` comment.
- **Run test jobs on the Mac only from repos of mine, public or private.** diffpack's end-to-end tests are the heavy test. The private `philfreshman/backyard-test` (`git@github.com:philfreshman/backyard-test.git`) stays the place for anything that might break. A public repo only once the trust check (#26) is merged and its end-to-end fork check in `backyard-test` has passed (see [docs/security.md](docs/security.md)).

## Git and GitHub workflow

- `development` is the default branch. Branch off the latest `development` (`feat/…`, `fix/…`, `docs/…`, `ci/…`) and open the PR into `development`. `main` is for releases only: release PRs go from `development` into `main`, and `release.yml` tags a release from each merge and moves the major tag (`v0`). The steps, with the fundo and diffpack canaries, are in `CONTRIBUTING.md`, "Releases". Every commit in the repo counts towards the version, not only the action's, so mark a commit breaking (`!`) only when it breaks the action for the repos that use it.
- Conventional Commits. No Claude attribution, such as a `Co-Authored-By:` trailer for Claude or a "Generated with …" line, in commits or PR bodies.
- Stage files by explicit path, never `git add -A` or `git add .`. Other sessions may have untracked files in the same working tree. Check with `git diff --cached --stat` before committing.
- Before every commit and push, check `git branch --show-current`. Push with an explicit refspec (`git push origin HEAD:<branch>`), never a bare `git push`: the checkout has been switched to `development` mid-session in other repos, and bare pushes then landed on it.
- Each commit is final for the lines it touches. A later commit on the same branch must not rework what an earlier one added. To fold a fix into the commit it belongs to, commit it with `git commit --fixup=<sha>`, run `GIT_SEQUENCE_EDITOR=: git rebase -i --autosquash "$(git merge-base origin/development HEAD)"` (the `:` accepts the plan without opening an editor), then push with `git push --force-with-lease origin HEAD:<branch>`. To rebuild the commits from scratch instead, use `git reset --soft <base>`.
- Never use `git stash` to set changes aside for a check. Copy the files to the scratchpad and restore them with `git show HEAD:<path>`.
- **Issue progress goes in the issue body** (tick the boxes, add PR links), not in status comments.

## Renovate and pinned tool versions

Renovate (`renovate.json`, run daily by `.github/workflows/renovate.yml`) opens one grouped PR into `development` on Saturdays and merges it itself once every check is green. A tool version pinned in a workflow or Dockerfile needs a `# renovate: datasource=… depName=…` comment right above its `*_VERSION` key, or Renovate never updates it. In workflows and actions only, a release download checked against a SHA-256 puts its `*_SHA256` key between the comment and the `*_VERSION` key (see actionlint in `ci.yml`); the manager for that does not read Dockerfiles, and a key between the comment and the `ARG` there stops Renovate from seeing the version at all. A GHCR image gets no release dates, so its version comes from GitHub releases (`docs/releases-and-tooling.md`, "Repo tooling"). The same goes for Docker Hub's `docker` image: it has too many tags for a signed-out Renovate to read their dates, so the Docker-in-Docker image takes its Docker version from `moby/moby`'s releases. The bun version is `packageManager` in `package.json` and `constraints.bun` in `renovate.json`; change both together.

## Adding a package

A new package must be added to the `references` in the root `tsconfig.json`, or typecheck skips it. Package tsconfigs include only `src`, so config files at a package root must be added to its `include`.

## Things learned in my other repos

- **"Flaky" Playwright tests are usually the wrong server.** A preview server without `--strictPort` moves to the next free port, and Playwright then tests whatever else answers (often another worktree's build). Always use `--strictPort`, and check the port with `lsof -ti:<port> -sTCP:LISTEN` before believing a strange failure.
- **The Claude desktop app's Browser pane pauses animation when hidden** (`document.hidden` is true, `requestAnimationFrame` stops). Screenshots then show only the first frame. Don't judge live updates (like a following log) from a screenshot of a hidden pane.
