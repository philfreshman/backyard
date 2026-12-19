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

Other fallbacks: `missing_token`, `invalid_token`, `invalid_request` and `error` (anything
unexpected, such as GitHub being unreachable).

## Approval

An approved run is recorded in the device's `DeviceSession` for 24 hours (GitHub's queue
timeout), and the device gets `{"type":"prepare","runId","repository","image"?}` to pre-pull the
image. The image is kept for 10 minutes. Runners are only created for approved runs, see
[runners](runners.md).
