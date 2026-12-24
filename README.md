# backyard-ci

Run your own GitHub Actions jobs on your own machine, and fall back to GitHub-hosted runners
whenever that isn't safe or possible.

**Website:** <https://philfreshman.github.io/backyard/>

## Architecture

```
 GitHub ──webhooks──▶ worker (Cloudflare) ◀──WebSocket── desktop app (your machine)
   ▲                     ▲                                   │
   │                     │ OIDC token                        │ JIT runner in a
   │                 pick-runner action                      │ short-lived container
   └─────────────── runner: backyard-<run_id> | ubuntu-latest ◀┘
```

1. A workflow's first job uses the **pick-runner action**. It sends the job's OIDC token to the
   worker and gets back the runner label for the remaining jobs.
2. The **worker** verifies the token, checks that the run was triggered by the linked owner (no
   forks) and that the owner's device is online. If so it answers `backyard-<run_id>`, otherwise
   `ubuntu-latest`. When the job is queued it mints a just-in-time runner config for exactly that
   label and pushes it to the device.
3. The **desktop app** keeps a WebSocket to the worker, runs each approved job in its own
   short-lived container and reports back.

Any error along the way means the run goes to `ubuntu-latest`.

To get started, see [getting started](docs/getting-started.md). Read the
[security model](docs/security.md) first: runs you trigger run their code on your machine, and
backyard-ci checks who triggered a run, not who wrote the code.

## Repository layout

| Path       | What                                                 | Stack                                         |
| ---------- | ---------------------------------------------------- | --------------------------------------------- |
| `worker/`  | Webhook receiver, linking, `pick` endpoint, presence | Cloudflare Worker + Durable Object (Wrangler) |
| `action/`  | Source of the [pick-runner action][action]           | TypeScript, bundled with esbuild              |
| `desktop/` | Tray app and dashboard; `core/` holds GUI-free logic | Tauri 2 (Rust) + Vite web UI                  |
| `website/` | The page that explains Backyard, with its downloads  | Static page, built with Vite                  |
| `docs/`    | User and design docs                                 | Markdown                                      |
| `e2e/`     | Sample repository for the end-to-end test            | GitHub Actions workflows                      |

[action]: https://github.com/philfreshman/backyard-ci

## Development

Requirements: Node 22+, pnpm 10, Rust stable, and the
[Tauri system dependencies](https://v2.tauri.app/start/prerequisites/) for the desktop app.

```sh
pnpm install

pnpm lint            # lint + format check: oxlint and oxfmt for desktop/, Biome for the rest
pnpm typecheck
pnpm test            # all packages, including `cargo test` for the desktop crates

pnpm build:worker    # wrangler dry-run bundle into worker/dist
pnpm build:action    # bundle into action/dist (committed, CI checks it is up to date)
pnpm build:desktop   # tauri build
pnpm build:website   # the page into website/dist

pnpm test:mac-installers   # builds and checks both Mac installers; only on a Mac, not in CI
```

The desktop tests also check changed workflows with [actionlint](https://github.com/rhysd/actionlint)
if it is installed. CI always does.

Rust code is checked with `cargo fmt` and `cargo clippy` from `desktop/`.

`pnpm install` also puts a `pre-push` hook into `.git/hooks`: GitGuardian looks for secrets in new commits before a
push. To use it, once per machine: `brew install ggshield`, `ggshield auth login`, then `ggshield api-status` to
check. Without that you can push as before. To switch the hook off, empty the file; a deleted one comes back.
