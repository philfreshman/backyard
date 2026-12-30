# Working on Backyard

## What to read when

- **Before you change a part:** [docs/README.md](docs/README.md) lists the page about it. The pages say what
  the code does now, so correct the ones that your change makes wrong in the same PR.
- **Something new is stored or sent:** add it to [docs/security.md](docs/security.md).
- **Only real GitHub or the real app can prove your change:** add the manual steps to
  [docs/e2e.md](docs/e2e.md), and list them in the PR as not verified.
- **You review a PR or a diff:** hold it against every rule in [CODING_STANDARDS.md](CODING_STANDARDS.md).

## Old versions meet new ones

The app and the worker are released separately, so each meets older and newer versions of the other.

- The worker closes the connection over a device message it doesn't know. Give a new one a feature name in
  `FEATURES` (`worker/src/devices/protocol.ts`) and in `needed_feature` (`desktop/core/src/connection.rs`). The
  app then sends it only to a worker that lists the feature in `ready`.
- The app silently drops a worker message it can't read. A new field is optional on the side that reads it.
- Files from older app versions must still load: a new field is an `Option` or has a `#[serde(default)]`.

## Platforms and the real app

- Build and check for macOS. Windows and Linux are on hold until the first public release: keep their code, and
  keep it compiling on Ubuntu, where CI builds the app. Jobs still run in Linux containers.
- An app you start shares the data folder and the keychain entry with an installed Backyard. Test the core with
  temporary folders and fakes, and look at the window on its
  [page with made-up data](docs/window.md#look-at-the-window), which `bun run dev` in `desktop/` serves.

## Check a change

- From the root: `bun run lint`, `bun run dead-code`, `bun run typecheck` and `bun run test`. Keep the `run`:
  `bun test` is a command of Bun's own.
- After a change in `action/`: `bun run build:action`, and commit `action/dist`.
- After a change to Rust code, in `desktop/`: `cargo fmt --all --check` and
  `cargo clippy --workspace --all-targets -- -D warnings`. From the root: `bun run dead-code:rust`.
- `bun run test` leaves out the tests that need a running container engine. Those of the core library run in
  `desktop/` with `cargo test -p backyard-core --lib -- --ignored real_engine --skip real_engine_checks_images`.
- The test skipped there downloads GitHub's runner each time, which takes minutes on a slow connection. Run it
  locally only if you change the image check, the download of the runner, or the code that creates and runs
  containers: `cargo test -p backyard-core --lib -- --ignored --nocapture real_engine_checks_images`. It prints how
  long each image and check took. Otherwise leave it to CI, which runs it on every pull request.
- [README.md](README.md#development) lists the other builds, and [ci.yml](.github/workflows/ci.yml) has all that CI runs.

## Commits and PRs

- Branch off `development`, the default branch, and open PRs against it. `main` changes only for
  [a release](docs/releasing-app.md#make-a-release) or what can't wait for one.
- The owner merges, deploys the worker and the website, releases, and pushes version tags. Do one of these, or a
  force-push, only when told to. One exception: a run of the factory (`/factory:deliver`) merges its own PRs into
  `development`, once its review has approved them and CI is green. That deploys and releases nothing. It never
  merges into `main`.
- Open PRs as drafts. The reviewer marks them ready once the review is done and CI is green. In a run of
  the factory, its stage Land does that after the review, and then waits for CI before it merges. A stacked PR stays
  a draft until its base is in the default branch.
- Commit IDs have 64 characters (SHA-256). Read them with `git rev-parse`.
- Write each paragraph of a commit body as one line.
- Made-up secrets in tests are plain words, such as `correct-horse/batteries`, without anything like `password=`
  in front, from the first commit on. GitGuardian scans every commit, so a later fix leaves its check red.
