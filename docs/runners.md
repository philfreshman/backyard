# Just-in-time runners

The worker never registers a long-lived runner. For every queued job of an approved run it
creates a single-use just-in-time (JIT) runner and hands its config to the device.

When a `workflow_job` webhook arrives with `action: queued` and the label `backyard-<run_id>`
of its own run:

1. The installation must be linked to a device, otherwise the event is ignored.
2. `pick` must have approved that run for that device, for the same repository. Otherwise no
   runner is created and the run is cancelled (see below).
3. The device must be online.
4. The worker mints an installation token limited to the repository with
   `administration: write` and calls
   `POST /repos/{owner}/{repo}/actions/runners/generate-jitconfig` with
   `name: backyard-<run_id>-<job_id>`, `runner_group_id: 1` and exactly one label,
   `backyard-<run_id>`.
5. The device gets
   `{"type":"job","runId","jobId","runAttempt","repository","name"?,"workflow"?,"branch"?,"commit"?,"triggeringActor","labels":["backyard-<run_id>"],"image"?,"jitConfig"}`
   and starts the runner with it in its own container (see [desktop app](desktop.md#running-jobs)).
   `triggeringActor` is the login of whoever triggered the run `pick` approved. Before any step
   runs, the device checks that the job's run ID, repository and triggering actor match. If the
   device went offline before the config reached it, the worker deletes the runner again so no
   unused runner stays registered.
6. When the runner exits, the device reports
   `{"type":"job_finished","runId","jobId","outcome","detail"?}` with `outcome` `succeeded`,
   `failed` or `not_started`.

The JIT config is a credential for that one runner. The worker passes it straight to the device
and never stores or logs it.

Every `workflow_job` event (queued, in progress, completed) is also forwarded to the device as
`job_status`, with the job's name, workflow, branch and commit. For a completed job it carries GitHub's
result as `conclusion`, such as `success` or `failure`. That is the job's real result: GitHub's runner exits
with 0 even when the job failed, so `outcome` in `job_finished` only says whether the runner ran. A device
that is offline gets the result once it is back ([kept messages](device-connection.md#kept-messages)).

## No job waits for a runner

A job labelled `backyard-<run_id>` can only run on the JIT runner made for it. Whenever that
runner can't exist or can't finish, the worker gets the run out of the queue instead of letting
it wait for GitHub's 24-hour queue timeout.

| Situation                                                                             | What happens        |
| ------------------------------------------------------------------------------------- | ------------------- |
| Queued job whose installation isn't linked                                            | Cancel              |
| Queued job of a run `pick` didn't approve (e.g. an edited workflow forcing the label) | Cancel              |
| Device offline when the job is queued                                                 | Cancel, then re-run |
| Creating the runner fails, or the device drops before getting it                      | Cancel, then re-run |
| Device reports the runner never started (e.g. the image couldn't be pulled)           | Cancel, then re-run |
| Device handed the job but it didn't start within 10 minutes                           | Cancel, then re-run |
| Device offline for more than 2 minutes with jobs queued or running                    | Cancel, then re-run |

A **re-run** is a full re-run (`POST /actions/runs/{id}/rerun`). It is triggered by the App, so
`pick` sees a triggering actor that isn't the owner and answers `ubuntu-latest`: the run finishes
on GitHub. If the device comes back within the 2-minute grace period, nothing is cancelled.

Each run is handled by its own `RunRecovery` Durable Object. It cancels first, then retries the
re-run with backoff until the cancelled run has finished (at most 20 attempts per step). It
remembers the run for 24 hours, so the worker re-runs a run at most once: no re-run loops. It also
remembers why, so that the device hears the real reason when `pick` is asked for the re-run
([pick](pick.md#runs-that-the-worker-moved)).

Refused runs are only cancelled. The run's page shows it was cancelled by the Backyard CI App.
(A check run with a written explanation would need the App's `checks: write` permission.)

### Re-runs by someone else

A re-run of a run `pick` approved reuses that approval for 24 hours, even if someone else
started the re-run. This is allowed for now. Setting `triggeringActor` in
`dispatchDependencies` (`worker/src/index.ts`) refuses re-runs (attempt > 1) that the owner
didn't trigger: they are then cancelled like other refused runs.

The device's job-started check compares `GITHUB_TRIGGERING_ACTOR` with the login `pick` approved,
so on the device such a re-run fails before its first step either way.

## Uninstalling

When the App is uninstalled from an account, GitHub sends an `installation` `deleted` event and
the worker removes that installation's link.
