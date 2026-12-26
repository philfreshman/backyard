# Coding standards

For reviewers. These are judgement calls that no linter, type or CI check makes. Each rule is here because a review
found the mistake, or because only people keep two places in step. A review is done when every rule has been held
against the diff.

## Behavior

### Newer content wins over a late answer

An answer, or an error, is shown only if the window still wants it: the same job, step, search text and choice as
when it was asked for.

- **Why:** a slow answer showed the log of one job under the name of another.
- **Existing pattern:** the `requests` counter in `log-search.ts` and `job-log.ts` of `desktop/src/features/runs/`, and
  `isCurrent` in `desktop/src/features/workflows/workflow-setup.ts`.

### The only copy stays until the next one is safe

Whatever deletes, confirms or replaces data does so after the new place has it on disk, also when the disk is full
or many jobs end at once. A file that the app replaces is written under another name, synced to disk and then
renamed.

- **Why:** results, log lines and whole logs were lost between two places, and a power cut could leave an empty
  file.
- **Existing pattern:** `JobHistory::on_event` returns the `received` message only once the history is saved.
  `JobLogs` keeps a log until saving it was tried.
- **Existing helpers:** `json_file::write` for small JSON files, and `SavedLogs::save` for logs.

### What jobs print is only for the user

Files with output of jobs, and files that the user exports, are created readable by the user alone.

- **Why:** other users of the machine could read an exported log.
- **Existing helpers:** `private_file::create` for the app's own files and `private_file::save_text` for exports.
  `json_file::write` doesn't restrict who can read a file.

### Secrets are hidden while the text is still whole

Text that the app logs, saves, exports or sends goes through the filter before it is split or shortened. Lines that
belong together are joined for it. A new kind of secret is remembered at the moment the app gets it.

- **Why:** the filter can miss a piece of a secret, and pieces reached the log and the disk.
- **Existing helpers:** in `desktop/core/src/redact.rs`, `remember` and `remembered` for new secrets,
  `without_secrets` for messages, and `lines_without_known_secrets` for text whose lines must stay. `app_log` filters
  by itself, and so does `ReportDetail` for the text that goes to the worker.
  `desktop/core/tests/problem_report.rs` is the place to add a new secret to the tests.

### Everything kept has a limit in bytes

This holds in memory and on disk, and for input that somebody made up: empty lines, a thousand steps, huge numbers.
The limit counts everything that is stored, including copies and data kept only for comparing. A limit on the number
of entries is enough only if each entry has a largest size. Entries that other people can cause make room before
the owner's do.

- **Why:** a job with made-up steps could take gigabytes, although its visible text had a limit. Other people's runs
  could push the owner's out of the list.
- **Existing helpers:** `KeptLines` and `MAX_JOB_BYTES` in `desktop/core/src/job_log/`, `SavedLogs::tidy` for files,
  and `ExpiringEntries` in the worker.

### A job never waits for side work

The answer to `pick` goes out before any work that it doesn't depend on, and slow work with files or long texts
runs off the threads that the jobs use.

- **Why:** a slow store could delay `pick` until the action gave up, and an export held a thread that jobs need.
- **Existing helpers:** `inBackground` in `worker/src/pick/handler.ts`, and `spawn_blocking` as in
  `desktop/src-tauri/src/job_log.rs`.

### Texts and docs claim only what is true

Hold each sentence in the window, the docs and the PR description against the code. It names the limits and says
"may" where the app can't know.

- **Why:** a notice gave advice that could break a workflow file, and docs named steps that GitHub doesn't offer.

## Tests

### A test notices each broken connection between moved parts

When code moves or is split, break each connection between the parts once, one at a time, and run the tests. A
connection is any place where one part reaches another: a call, a callback that it gets, or a listener that is
passed on. Take it out, see a test fail, and put it back. If no test fails, add one that does.

- **Why:** all 526 tests passed after the window was split into parts. A reviewer then broke 44 connections, one at a
  time, and for 19 of them no test failed. Those 19 worked, but a later change could have broken them unnoticed.
- **Existing pattern:** in `desktop/test/dashboard.test.ts`, the test `follows the connection status` and the block
  `as time goes by`. Each test there fails without one of the connections in `desktop/src/app/`.

## Places to keep in step by hand

- **Repository names:** whatever stores them is added to `all_repositories` in `desktop/core/src/problem_report.rs`,
  or for the job history to `JobHistory::repositories`. Otherwise a problem report shows names that the user chose to
  hide.
- **New results:** `JobHistory::take_new_results` empties its list, so `notifications::due` stays its only caller. A
  second caller would take results away from the notifications.
- **Messages between app and worker:** both are tested with the same
  [examples](worker/test/devices/example-messages.json). The tests don't notice a new field, limit or odd value that
  no example has, so the change adds one. They also don't know the versions that are already installed or deployed. The
  worker closes the connection over a message it refuses, and the app drops one it can't read, so a job may never start.
- **Window and Rust:** the types in `desktop/src/api/` match what the Rust side serializes. No check compares them.
