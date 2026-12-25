# Live log and saved logs

While a job runs on your machine, its row under **Runs** has a **Log** button. It shows the steps of the job
with their states and times, and the lines of one step.

- **It follows the job.** The page stays at the newest line and goes on from step to step. Scroll up or choose
  another step, and it stays there and says how many lines are new. **Follow the log**, or scrolling back down
  to the end, follows the job again. Once the job is over, the page goes to the step that failed.
- **A failed job says first what went wrong:** its page begins with the [failed step and its last
  lines](#summary-of-a-failure).
- **Secrets show as `***`**, because GitHub's runner hides them before it writes a line.
- **Very long logs** start with their last 2000 lines, and **Show earlier lines** gets the ones before.
- **If the log can't be read**, the page says so. **Open on GitHub** is always there.

Once a job is over, the app saves its log on your machine, so the button stays and also works
[without an internet connection](#saved-logs). Jobs that ran on GitHub instead have
[their logs there](#logs-of-runs-on-github), and the app can show those too.

There is no button to run a job again. Backyard only takes runs that the owner starts, and a run that the GitHub App
starts doesn't count as that, so it would go to GitHub.

## Summary of a failure

The page of a failed job begins with the step that failed and the end of what it printed. The whole log is below.
**Copy for an AI assistant** copies this text, so that you can ask somebody who has neither the app nor the log.

- **You see exactly the text that is copied:** the repository, the job, the step and its last 50 lines. If the lines are
  long, there are fewer, so that they stay under 16 KB. Only a last line that is longer than that is there anyway.
- **What is or looks like a secret shows as `[hidden]`**, and this can hide harmless text too
  ([what it can miss](security.md#what-the-app-stores-on-your-machine)). Read the text before you share it. The app sends
  it nowhere.
- **If several steps failed**, it is the first one.
- **If the log doesn't say which step failed**, for example because the app lost touch with the container, the text says
  so. It then has a step whose end nobody saw or that was cancelled: the first of them with a line that is marked as an
  error, or else the last one. If all steps passed, it has the last step that did something.
- **When it comes:** once the job is over and GitHub says that it failed, or before that if a step in the log failed. If
  GitHub then says that the job passed or was cancelled, the summary goes away.

## Search, copy and export

- **The search goes through all steps of the job**, also through lines that the page hasn't loaded. It takes your text as
  it is, and capital letters don't matter. It counts lines, not words: "2 of 12 lines". **Enter** or **Next** goes on,
  **Shift+Enter** or **Previous** goes back, **Escape** ends the search, and **Cmd+F** (**Ctrl+F**) gets you to the field.
- **First error** goes to the first line that the log marks as an error in the step that failed. If that step marks none,
  it goes to the step's last line.
- **Copy this step** copies all lines of the step you see. **Export all steps** saves the whole job as a text file where
  you want it. Both give plain text without color codes, and say so where lines are missing.

A log with 200,000 lines (22 MB) takes about 80 ms to search in the app, on a Mac with Apple Silicon. An ignored test
measures it, and the summary of a failure in such a log, which takes about 100 ms:

```sh
cd desktop
cargo test --release -p backyard-core --test log_archive -- --ignored --nocapture
```

## Saved logs

The app itself saves the log of each job when the job ends, whether it passed, failed or was cancelled, and whether
or not the window is open. Nothing waits for it. The logs stay on your machine
([what that means for secrets](security.md#what-the-app-stores-on-your-machine)).

- **How long:** 14 days, or 1, 3, 7, 30 or 90 under Settings › **Saved logs**. The app deletes older logs when it starts,
  after each job, once an hour, and right after you choose fewer days.
- **How much:** 500 MB for all logs together. If they need more, the oldest go first.
- **No log without its job:** when a job leaves the [job history](desktop.md#job-history), its log goes too. The row of a job
  whose log is gone has no **Log** button. If the history can't be read, the logs of the jobs in it are deleted as well,
  and **Runs** says so.
- **Delete all saved logs** in the settings asks first. It doesn't touch the logs of running jobs.
- **What is missing is said.** If a step printed more than the app keeps, the page says how many lines are missing at the
  start. If the app quit during the job or lost touch with its container, or if a page of the log never came, it saves
  what it has, and the page says that lines can be missing. Where the app knows the place, the log has a line
  "Lines are missing here". The numbers after it are too low, since nobody knows how many are missing. If the step goes on
  for very long, this line goes with the other old ones. Then only the note at the top of the page is left.
- **After a crash** of the app or a power cut, the logs of the jobs that were running are lost.
- **A damaged file** can't break anything: the page says that the log can't be read, and **Open on GitHub** is there.

Each log is one file, `logs/<job ID>.json` in the app's data folder. It is written under another name first
and renamed once it is complete, so a crash leaves no half log. The name has only the number, nothing else
from GitHub. If a log can't be saved, for example because the disk is full, it stays in memory and the app tries again
after the next job and once an hour. It keeps the last five of these logs until it quits.

## Logs of runs on GitHub

A [run that went to GitHub](desktop.md#runs-that-went-to-github), and a job whose run was moved there, has a
**GitHub logs** button. It lists the jobs of that run on GitHub with their results. The log of each job that is over
opens in the same page as a log of this machine, with the same search, copy, export and summary of a failure.

- **The log comes straight from GitHub.** The app has no access to GitHub, so the Backyard server asks for the address
  of the log and passes on only that ([linking](linking.md#logs-of-runs-on-github)). The server never sees the log.
- **It isn't saved.** The app keeps the last one that you opened in memory, until you open another one from GitHub, delete
  the saved logs or quit. **Export all steps** saves it where you want it.
- **If GitHub has no log any more**, the page says so. GitHub deletes logs after 90 days, unless the repository
  [has another limit](https://docs.github.com/en/organizations/managing-organization-settings/configuring-the-retention-period-for-github-actions-artifacts-and-logs-in-your-organization),
  and anybody who can write to the repository can delete them earlier.
- **While a job runs**, GitHub doesn't hand out its log. **Refresh** looks again.
- **The Backyard server has to be new enough.** With an older one, the page says that it is too old.
- **The same limits apply** as for a log of this machine: 20,000 lines or 8 MB per step, and 24 MB per job. The app
  doesn't download a log of more than 200 MB, and says so. It downloads one log at a time: a new download stops the
  one before.

GitHub hands out the log as one text that doesn't say which step a line belongs to. It names the steps and when they
ran, but only to the second. The app gives each line to the step whose time it is from. If a step ends and the
next one begins within the same second, it goes by the line that the runner prints first for a step, such as
`##[group]Run …`. An action that is made of several steps prints such lines too, so a few lines around such a moment can
be shown one step too early or too late. No line gets lost by this.

What the app does to protect the address and the log is in the [security model](security.md#logs-of-runs-on-github).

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
  Of a message with several lines the trace adds only the first, because what follows an entry of the runner can
  also come from a library that hides no secrets.
- **A page is deleted within a second after its step.** So the app follows each job from the start, whether or not
  the window shows it. If a step is so quick that its page was missed, its lines come from the job's own page, which has the
  lines of all steps.
- **Which page belongs to which step** is in the trace, which names the record of each step. The planned steps
  come in the same order as their records. If the trace doesn't name a record, its page goes to the step
  that is running without one, which is a guess. If there is no such step, it becomes a "Step without a name".
- **Steps that run at the same time** get their lines only from the pages, because the trace doesn't say whose line it is.

The records and the lines are only in the trace if it is set to be verbose, so the job's container sets
`GITHUB_ACTIONS_RUNNER_TRACE=1`. This changes only what the runner writes to its traces, and it hides the secrets in
its own entries there as well. The steps see the variable too. The trace grows by at most some 2000 lines a second, and
is gone with the container. If you turn on `ACTIONS_RUNNER_DEBUG`, the longer trace is part of the diagnostic logs that
the runner sends to GitHub. It then also has the inputs of the actions, and the environment variables of programs that a
step left running. The runner hides the secrets that it knows in them.

The script sends the whole trace to the app, with the job's description in it. The app takes the steps, their times and
the lines out of it, and drops the rest at once.

## Why it can't break or slow a job

- A small [script](../desktop/core/src/job_log/follow.sh) in the job's container reads the files and sends what is new.
  It has the lowest priority (`nice` 19) and looks four times a second, which took about 3 % of one processor core.
- It changes none of the runner's files. It gives each page a second name in a folder of its own, so that the content
  stays until it is sent, even after the runner deleted the page.
- The runner doesn't know about the script and never waits for it. If the script can't start or fails, the app
  writes that to its log, without any line of the job, and the job goes on.
- A step can print faster than the script sends. Then the script leaves out whole pages and sends only how many lines
  they have, since the app wouldn't keep them anyway. So the newest lines still come, with their right numbers.
- **The last lines of such a step can be missing** if the container ends while the script is still sending, up to about a
  second after a step that printed 40 MB. The script looks for new pages after each piece it sends. If it still misses one,
  because the runner deletes it at once, those lines are missing too. The app notices both by the number and the size of
  the pages, and marks the place. Steps with up to 25,000 lines came whole in every try with the real runner, also at the
  very end of a job.
- Once the container has ended, the app waits at most two seconds for the last lines.
- What is kept of a log is limited: 8 KB per line, 20,000 lines or 8 MB per step, and 24 MB per job. The oldest lines
  go first. While the job runs, up to 8 MB of the job's own page can come on top, for steps whose page was missed.

A step runs as the same user as the script, so a job can write nonsense into its own log. It doesn't even need
the files: a later line of a message such as `::error::a%0Ab` looks like an entry of the runner if it is written like one,
and can add a step or end one. It can't reach the log of another job, and the window shows every line as plain text.

## In the code

`desktop/core/src/job_log`: `follow.rs` and `follow.sh` get the files, `frames.rs` is how they are sent,
`page_progress.rs` notices missing pages, `trace.rs` and `lines.rs` read them, `job.rs` and `step.rs` put them together,
and `store.rs` keeps the logs of running jobs.

`desktop/core/src/log_archive`: a `Transcript` (`transcript.rs`) is a whole log, wherever it comes from. `search.rs`,
`text.rs` and `failure.rs`, the summary of a failure, only know transcripts. `saved.rs` keeps them in files, and
`archive.rs` is what the window asks: it takes the log from memory while the job runs and from its file afterwards. It
also has the log from GitHub that was opened last.

`desktop/core/src/github_log` gets a log from GitHub: `address.rs` decides which addresses the app opens, and
`download.rs` loads the log. `job_log/downloaded.rs` cuts it into steps while it arrives.

In the window, `log-view.ts` shows lines and knows nothing of jobs, `log-search.ts` is the search,
`failure-summary.ts` is the summary, and `job-log.ts` is the page. `github-run.ts` lists the jobs of a run on GitHub.

[`tests/job_log.rs`](../desktop/core/tests/job_log.rs) checks this against what the real runner wrote. When the runner has
changed, run it with a container engine. It gives a job to the runner's worker, without GitHub, and can renew the
recording that CI uses:

```sh
cd desktop
BACKYARD_CI_RECORD=1 cargo test -p backyard-core --test job_log -- --ignored --exact the_real_runner
```

It uses the same engine as the app, but containers and volumes of its own. `BACKYARD_CI_ENGINE_SOCKET=<path of a socket>`
names another engine. CI runs this test too, without renewing the recording, and
`a_huge_step_of_the_real_runner_is_saved`, where a step prints faster than the script can send. That one checks the order
of the lines. A page can be missed in it, and then it only checks that the log says so.

In both the container stays five seconds longer than the job, so that the script can catch up also on a busy machine. So
they don't show how much of the last lines is missing when a container ends at once.
