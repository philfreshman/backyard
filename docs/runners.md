# Just-in-time runners

The worker never registers a long-lived runner. For every queued job of an approved run it
creates a single-use just-in-time (JIT) runner and hands its config to the device.

When a `workflow_job` webhook arrives with `action: queued` and the label `backyard-<run_id>`
of its own run:

1. The installation must be linked to a device, otherwise the event is ignored.
2. `pick` must have approved that run for that device, for the same repository. Otherwise no
   runner is created (#8 cancels such runs).
3. The device must be online.
4. The worker mints an installation token limited to the repository with
   `administration: write` and calls
   `POST /repos/{owner}/{repo}/actions/runners/generate-jitconfig` with
   `name: backyard-<run_id>-<job_id>`, `runner_group_id: 1` and exactly one label,
   `backyard-<run_id>`.
5. The device gets
   `{"type":"job","runId","repository","labels":["backyard-<run_id>"],"image"?,"jitConfig"}` and
   starts the runner with it. The device checks that the job it runs matches `runId` and
   `repository` (#13). If the device went offline before the config reached it, the worker
   deletes the runner again so no unused runner stays registered.

The JIT config is a credential for that one runner. The worker passes it straight to the device
and never stores or logs it.

Every `workflow_job` event (queued, in progress, completed) is also forwarded to the device as
`job_status`.
