# pick-runner

The composite GitHub Action other repos use to send a job to the Mac or to a GitHub-hosted runner (`philfreshman/backyard/actions/pick-runner@v0`). The design is in "Pick-runner" in [docs/job-flow.md](../../docs/job-flow.md#pick-runner).

Use it as `@v0`: that tag moves to every new `v0.x.y` release, and a breaking change becomes `v1.0.0` without touching it. Until the first release, `v0.1.0`, the tag does not exist yet. How releases are made: "Releases" in [CONTRIBUTING.md](../../CONTRIBUTING.md).

## Usage

Start the workflow with a short job on a GitHub-hosted runner, and let the real jobs run where it answers:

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

Keep jobs that must not run twice, such as a deploy or a release, out of a workflow that uses the action, in a workflow of their own. When the Backyard app quits while a job of a run waits for the Mac, it cancels that run and re-runs all its jobs, so the job goes to GitHub ("Quitting, sleep and draining" in [docs/app.md](../../docs/app.md#quitting-sleep-and-draining)): the jobs of that run that had already ended run again too.

## Inputs

| Input | Default | Meaning |
|:--|:--|:--|
| `token` | (none) | `RUNNER_STATUS_TOKEN`, a fine-grained token with "Administration: read" (see "Token setup" in [docs/github-access.md](../../docs/github-access.md#token-setup)) |
| `label` | `backyard` | Runner label to answer when the Mac accepts |
| `gate-label` | `backyard-gate` | Label of the repo's gate runner |
| `fallback` | `ubuntu-latest` | Runner to answer otherwise |

## Outputs

| Output | Meaning |
|:--|:--|
| `runner` | The label to put in `runs-on` |
| `reason` | Why, in one word (see below) |

## The rule

The action answers `label` only when both are true:

1. **The event is trusted:** a `push`, or a `pull_request` whose head repo is this repo. A pull request from a fork is not trusted, so strangers' code never reaches the Mac.
2. **The repo's gate is online:** `GET /repos/{owner}/{repo}/actions/runners` lists a runner with `gate-label` and status `online`.

Otherwise it answers `fallback`, and `reason` says why:

| `reason` | `runner` | When |
|:--|:--|:--|
| `mac` | `label` | Trusted event, gate online |
| `untrusted-event` | `fallback` | A fork pull request, or any event other than `push` and `pull_request` |
| `no-token` | `fallback` | `token` is empty, for example because the repo has no `RUNNER_STATUS_TOKEN` secret |
| `gate-offline` | `fallback` | The gate is offline, or the repo has no gate |
| `api-error` | `fallback` | The runner list could not be read: an error status (such as an expired token), a timeout, or an answer that is not a runner list |

The same answer and reason go into the job's step summary as one line, and into the log.

**Every other event type goes to `fallback`, on purpose.** `workflow_dispatch`, `schedule`, `pull_request_target`, `merge_group`, `workflow_run` and the rest never reach the Mac, even when the repo owner starts them. Some of them could be trusted, but each needs its own thought (`pull_request_target` runs with the base repo's secrets, `workflow_run` can be started by a fork's pull request), so widening the rule is a later, separate change with its own tests.

## It never fails the calling workflow

A missing token, an API error or a timeout all answer `fallback`, and the step still succeeds. Each try of the request to GitHub waits at most 10 s (5 s to connect), and it is tried again at most twice on errors that may pass, such as a timeout or a 5xx answer. No retry starts after 20 s, even when GitHub asks for a longer wait (`Retry-After`), so the request takes at most about 30 s in all.

The token is never printed and never written to the step summary or the outputs. It reaches `curl` through stdin, so it does not show in the runner's process list either, and the script removes it from its environment, so no command it starts inherits it.

## How it is built

- `action.yml` passes the inputs and the event in the environment to one step, `pick-runner.sh`. actionlint does not look inside composite actions, so the logic lives in `.sh` files that shellcheck checks.
- `rule.sh` holds the rule as two pure functions: `is_trusted_event` (event, repo, head repo) and `gate_is_online` (the runner list on stdin). They answer with their exit status.
- `pick-runner.sh` is the glue: it checks the event, the token, asks GitHub for the runners and writes the outputs and the summary.
- `test/` holds the unit tests (Vitest). They call the functions in `rule.sh` directly, and run `pick-runner.sh` whole with a fake `curl` first on the `PATH`. `bun run test` at the repo root runs them with every other test.
- The `pick-runner` jobs in Backyard's CI (`.github/workflows/ci.yml`) run the action as other repos call it, from `uses: ./actions/pick-runner` without a token: it must answer `ubuntu-latest`, and a second job puts that answer in `runs-on`. Backyard has no gate and no token, so the Mac path is covered only by the unit tests and by fundo and diffpack as the canaries.
