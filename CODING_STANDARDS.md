# Coding standards

For reviewers. These are judgement calls that no linter, type or CI check makes. Each rule is here because the
mistake came up in more than one pull request, or because only people keep two places in step. A review is done
when every rule has been held against the diff.

## Behavior

### Newer content wins over a late answer

An answer, or an error, is shown only if the window still wants it: the same job, step, search text and choice as
when it was asked for.

- **Why:** a slow answer showed the log of one job under the name of another.
- **Existing pattern:** the `requests` counter in `desktop/src/log-search.ts` and `desktop/src/job-log.ts`, and
  `isCurrent` in `desktop/src/workflow-setup.ts`.

### The only copy stays until the next one is safe

Whatever deletes, confirms or replaces data does so after the new place has it on disk, also when the disk is full
or many jobs end at once.

- **Why:** results, log lines and whole logs were lost between two places.
- **Existing pattern:** `JobHistory::on_event` returns the `received` message only once the history is saved.
  `JobLogs` keeps a log until saving it was tried.

### Files survive a crash, and what jobs print is only for the user

A file that the app replaces is written under another name, synced to disk and then renamed. Files with output of jobs, and
files that the user exports, are created readable by the user alone.

- **Why:** a power cut could leave an empty file, and other users of the machine could read an exported log.
- **Existing helpers:** `json_file::write` for small JSON files (it doesn't restrict who can read them),
  `private_file::create` and `private_file::save_text` for private ones, and `SavedLogs::save` for both together.

### Secrets go before text is split or shortened

The filter sees the whole text first. Splitting into lines, shortening, saving and showing come after it. A new kind
of secret is remembered at the moment the app gets it.

- **Why:** the filter can miss a piece of a secret, and pieces reached the log and the disk.
- **Existing helpers:** in `desktop/core/src/redact.rs`, `remember` and `remembered` for new secrets,
  `without_secrets` for messages, and `lines_without_known_secrets` for text whose lines must stay. `app_log` filters
  by itself. `desktop/core/tests/problem_report.rs` is the place to add a new secret to the tests.

### Everything kept has a limit in bytes

This holds in memory and on disk, and for input that somebody made up: empty lines, a thousand steps, huge numbers.
The limit counts everything that is stored, including copies and data kept only for comparing. A limit on the number
of entries is enough only if each entry has a largest size.

- **Why:** a job with made-up steps could take gigabytes, although its visible text had a limit.
- **Existing helpers:** `KeptLines` and `MAX_JOB_BYTES` in `desktop/core/src/job_log/`, `SavedLogs::tidy` for files,
  and `ExpiringEntries` in the worker.

### A job never waits for side work

The answer to `pick` goes out before any work that it doesn't depend on, and slow work with files or long texts runs off the threads that the
jobs use.

- **Why:** a slow store could delay `pick` until the action gave up, and an export held a thread that jobs need.
- **Existing helpers:** `inBackground` in `worker/src/pick/handler.ts`, and `spawn_blocking` as in
  `desktop/src-tauri/src/job_log.rs`.

### Texts and docs claim only what is true

Hold each sentence in the window, the docs and the PR description against the code. It names the limits and says
"may" where the app can't know.

- **Why:** a notice gave advice that could break a workflow file, and docs named steps that GitHub doesn't offer.

## Places to keep in step by hand

- **Repository names:** whatever stores them is added to `all_repositories` in `desktop/core/src/problem_report.rs`,
  or for the job history to `JobHistory::repositories`. Otherwise a problem report shows names that the user chose to
  hide.
- **New results:** `JobHistory::take_new_results` empties its list, so `notifications::due` stays its only caller. A
  second caller would take results away from the notifications.
- **Messages between app and worker:** the lengths that `parseDeviceMessage` in `worker/src/devices/protocol.ts`
  accepts also hold where the app builds the message. The worker closes the connection over a longer one.
- **Window and Rust:** the types in `desktop/src/api.ts` match what the Rust side serializes. No check compares them.
