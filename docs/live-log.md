# Live log

While a job runs on your machine, its row under **Runs** has a **Log** button. It shows the steps of the job
with their states and times, and the lines of one step.

- **It follows the job.** The page stays at the newest line and goes on from step to step. Scroll up or choose
  another step, and it stays there and says how many lines are new. **Follow the log**, or scrolling back down
  to the end, follows the job again. Once the job is over, the page goes to the step that failed.
- **Secrets show as `***`**, because GitHub's runner hides them before it writes a line.
- **Very long logs** start with their last 2000 lines, and **Show earlier lines** gets the ones before.
- **If the log can't be read**, the page says so. **Open on GitHub** is always there.

The app keeps the logs of the running jobs and of the last five that ended in memory, and forgets them when it
quits. It doesn't save them. It has no log of a job that ran before the app started.

There is no button to run a job again. Backyard only takes runs that the owner starts, and a run that the GitHub App
starts doesn't count as that, so it would go to GitHub.

## Where the lines come from

The runner (`actions/runner`) writes two kinds of files to its `_diag` folder. Neither is documented, and the app
always uses the newest runner, so a new version can change them. This is what 2.339.1 does:

| File                                   | What the app takes from it                                                |
| -------------------------------------- | ------------------------------------------------------------------------- |
| `pages/<timeline>_<record>_<n>.log`    | The lines of a step, each message with its time. A new file every 8 MB    |
| `Worker_<time>-utc.log`, its own trace | Which steps there are, how they are going, and the newest lines of a step |

- **The pages alone are too slow.** The runner holds back the last few KB of a page until the step ends, so a step
  that prints little would show nothing at all. The trace has each line at once, but leaves some out when a step
  prints very many. So the pages say what the log is, and the trace adds the lines that no page has yet.
- **A page is deleted within a second after its step.** So the app follows each job from the start, whether or not
  the window shows it. If a step is so quick that its page was missed, its lines come from the job's own page, which has the
  lines of all steps.
- **Which page belongs to which step** is in the trace, which names the record of each step. The planned steps
  come in the same order as their records. If the trace doesn't name a record, its page goes to the only step that
  can have written it. Otherwise it becomes a "Step without a name", rather than one with a wrong name.
- **Steps that run at the same time** get their lines only from the pages, because the trace doesn't say whose line it is.

The records and the lines are only in the trace if it is set to be verbose, so the job's container sets
`GITHUB_ACTIONS_RUNNER_TRACE=1`. This changes only what the runner writes to that file, and it hides the secrets there
as well. The steps see the variable too. If you turn on `ACTIONS_RUNNER_DEBUG`, the longer trace is part of the
diagnostic logs that the runner sends to GitHub.

## Why it can't break or slow a job

- A small [script](../desktop/core/src/job_log/follow.sh) in the job's container reads the files and sends what is new.
  It has the lowest priority (`nice` 19) and looks four times a second, which took about 3 % of one processor core.
- It changes none of the runner's files. It gives each page a second name in a folder of its own, so that the content
  stays until it is sent, even after the runner deleted the page.
- The runner doesn't know about the script and never waits for it. If the script can't start or fails, the app
  writes that to its log, without any line of the job, and the job goes on.
- Once the container has ended, the app waits at most two seconds for the last lines.
- What is kept in memory is limited: 8 KB per line, 20,000 lines or 8 MB per step, and 24 MB per job. The oldest lines
  go first.

A step runs as the same user as the script, so a job can write nonsense into its own log. It can't reach the log of
another job, and the window shows every line as plain text.

## In the code

`desktop/core/src/job_log`: `follow.rs` and `follow.sh` get the files, `frames.rs` is how they are sent, `trace.rs`
and `lines.rs` read them, `job.rs` and `step.rs` put them together, and `store.rs` keeps the logs for the window. In the window,
`log-view.ts` shows lines and knows nothing of jobs, and `job-log.ts` is the page.

[`tests/job_log.rs`](../desktop/core/tests/job_log.rs) checks this against what the real runner wrote. When the runner has
changed, run it with a container engine. It gives a job to the runner's worker, without GitHub, and can renew the
recording that CI uses:

```sh
cd desktop
BACKYARD_CI_RECORD=1 BACKYARD_CI_ENGINE_SOCKET=/var/run/docker.sock \
  cargo test -p backyard-core --test job_log -- --ignored
```
