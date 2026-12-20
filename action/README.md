# backyard-ci pick-runner

The first job of a workflow. It decides whether the rest of the run executes on your own device
(through backyard-ci) or on a GitHub-hosted `ubuntu-latest` runner.

## Usage

```yaml
name: CI

on: [push, pull_request]

jobs:
  pick:
    runs-on: ubuntu-latest
    permissions:
      id-token: write # lets the action prove which run is asking
    outputs:
      runner: ${{ steps.pick.outputs.runner }}
    steps:
      - id: pick
        uses: philfreshman/backyard-ci@v1
        with:
          image: ghcr.io/catthehacker/ubuntu:act-24.04 # optional

  test:
    needs: pick
    runs-on: ${{ needs.pick.outputs.runner }}
    steps:
      - uses: actions/checkout@v7
      - run: make test
```

Every job that should be able to run on your device uses
`runs-on: ${{ needs.pick.outputs.runner }}`.

Which runs may use your device, and what a job can reach there: [security model](https://github.com/philfreshman/backyard/blob/main/docs/security.md).

## Inputs

| Input             | Default                                         | Description                                                         |
| ----------------- | ----------------------------------------------- | ------------------------------------------------------------------- |
| `image`           |                                                 | Container image for the jobs on your device, pre-pulled on approval |
| `worker-url`      | `https://backyard-ci.philipswiezak.workers.dev` | The backyard-ci worker                                              |
| `timeout-seconds` | `10`                                            | How long to wait before falling back                                |

## Output

`runner`: `backyard-<run_id>` when the run goes to your device, otherwise `ubuntu-latest`.

## When it falls back to `ubuntu-latest`

The action never fails the job. The log line `Jobs run on ubuntu-latest (<reason>)` says why:

| Reason                               | Meaning                                                            |
| ------------------------------------ | ------------------------------------------------------------------ |
| `no_oidc_token`                      | No OIDC token: fork pull requests, or `id-token: write` is missing |
| `timeout`                            | The worker didn't answer within `timeout-seconds`                  |
| `worker_unreachable`, `worker_error` | The worker is down or answered with an error                       |
| `invalid_response`                   | The worker answered with something other than this run's label     |
| anything else                        | The worker's refusal, see [the pick endpoint][pick]                |

[pick]: https://github.com/philfreshman/backyard/blob/main/docs/pick.md

## Source

This action is developed in [`action/` of philfreshman/backyard](https://github.com/philfreshman/backyard/tree/main/action),
together with the worker and the desktop app. Please open issues and pull requests there.

## License

[MIT](LICENSE)
