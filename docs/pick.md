# The `pick` endpoint

`POST <worker>/pick` decides where a workflow run executes. The `pick-runner` action calls it
from the first job of a workflow.

## Request

```http
POST /pick
Authorization: Bearer <GitHub Actions OIDC token, audience backyard-ci>
Content-Type: application/json

{ "image": "ghcr.io/catthehacker/ubuntu:act-24.04" }
```

The body is optional. `image` must be a plain image reference (letters, digits, `._-/:@`, at
most 255 characters).

## Answer

Always `200`:

```json
{ "runner": "backyard-42" }
```

or

```json
{ "runner": "ubuntu-latest", "reason": "device_offline" }
```

## Checks

1. The token's signature is verified against GitHub's JWKS
   (`https://token.actions.githubusercontent.com/.well-known/jwks`, cached for an hour and
   refreshed on unknown key IDs), and its issuer, audience `backyard-ci`, expiry and not-before.
2. The worker authenticates as the App and reads the run
   (`GET /repos/{owner}/{repo}/actions/runs/{run_id}`) with an installation token limited to that
   repository and `actions: read`.
3. The run is refused unless all of these hold:

| Reason                       | Refused when                                                             |
| ---------------------------- | ------------------------------------------------------------------------ |
| `not_linked`                 | The repository's installation isn't linked to a device                   |
| `run_mismatch`               | The run's ID or repository differs from the token's                      |
| `actor_not_owner`            | `actor.id` isn't the linked owner                                        |
| `triggering_actor_not_owner` | `triggering_actor.id` isn't the linked owner                             |
| `fork_pull_request`          | A `pull_request`/`pull_request_target` run whose head repository differs |
| `device_offline`             | The owner's device isn't connected                                       |
| `device_paused`              | The device takes no new runs: it is about to [update](updates.md)        |

Other fallbacks: `missing_token`, `invalid_token`, `invalid_request` (the image isn't a plain image
reference) and `error` (anything unexpected, such as GitHub being unreachable). The body is only read once the
run itself is approved, so any reason in the table comes before `invalid_request`.

All of them are in [`reasons.ts`](../worker/src/pick/reasons.ts). The app has a sentence for each one
([`refusal-texts.ts`](../desktop/src/shared/refusal-texts.ts)), and a test of the app fails if one is missing.

## Telling the device

If the run's repository is linked, the device gets

```json
{
  "type": "run_refused",
  "runId": 42,
  "runAttempt": 1,
  "repository": "octo/repo",
  "workflowFile": "ci.yml",
  "reason": "device_offline",
  "refusedAt": 1798106400000,
  "delivery": "run:42:1"
}
```

so the app can say why the run went to GitHub ([runs page](desktop.md#runs-that-went-to-github),
[setup guide](setup-guide.md)). It never names who started the run. For a run that someone else started or
started again, it leaves out `workflowFile` too, and for one from a fork, where a stranger may have chosen that
name. The worker keeps the message until the device confirms it, 7
days at most, so a machine that was off hears of it later ([kept messages](device-connection.md#kept-messages)).

### Runs that the worker moved

If an approved run can't start or finish on the device, the worker cancels it and the App starts it again
([runners](runners.md#no-job-waits-for-a-runner)). `pick` answers that attempt with
`triggering_actor_not_owner`, but the device gets the real reason, and in `movedFrom` the attempt that was
meant for it:

| Reason            | The run was moved because                                                                       |
| ----------------- | ----------------------------------------------------------------------------------------------- |
| `device_lost`     | The device was offline when the job was queued, or for more than 2 minutes while it had the job |
| `job_not_started` | The device couldn't start the job, or didn't within 10 minutes                                  |
| `no_runner`       | No just-in-time runner could be made                                                            |

If somebody starts the run yet again, that attempt counts as theirs.

### Runs that can't be explained this way

- `not_linked`: there is no device to tell. `run_mismatch`: it isn't clear whose run it is.
- `missing_token`, `invalid_token` and `error`: the worker doesn't know, or can't prove, which run is asking.
- The run never asked, for example because its `pick` job failed. Without `id-token: write` it can't ask. The app
  can't know of such a run, but its [workflow check](workflow-check.md) finds the workflow, and the runs page
  names it.
- The action gave up on the worker, and its log says `timeout`, `worker_unreachable`, `worker_error` or
  `invalid_response`.

For these the log of the `pick` job on GitHub is the only place with a reason.

## Approval

An approved run is recorded in the device's `DeviceSession` for 24 hours (GitHub's queue
timeout), and the device gets `{"type":"prepare","runId","repository","image"?}` to pre-pull the
image. The image is kept for 10 minutes. Runners are only created for approved runs, see
[runners](runners.md).
