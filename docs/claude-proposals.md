# Proposals by Claude

Backyard changes a workflow by [fixed rules](workflow-setup.md). Some files need more than those: for
example a job that tests on Linux and macOS, of which only the Linux part can run on your machine. For
these, the app can ask Claude for a change. This is optional, and nothing else in Backyard needs it.

## What you need

[Claude Code](https://code.claude.com/docs/en/setup), installed on this computer and signed in. To sign
in, run `claude` in a terminal. Backyard has no Claude login of its own, and never reads, asks for or
stores yours. It starts the Claude Code that is already there, and only when you ask it to.

On Windows, Backyard finds Claude Code only if it was installed with Anthropic's installer or WinGet, not
with npm.

## How it goes

1. Tick jobs and choose **Show the change**, as always. If the fixed rules can't do it but Claude might,
   the app says why and offers to ask.
2. **See what Claude would get** shows the whole question. You can add a note. Nothing has been sent yet.
3. **Send to Claude** starts Claude Code. That can take a few minutes, and you can cancel it.
4. You see the proposal: a reason for each change, the jobs that Claude left alone and why, what to check
   yourself, and the file before and after.
5. **Copy the new file and open GitHub** works as in the [workflow setup](workflow-setup.md#how-it-goes).
   If the file changed on GitHub since then, nothing is copied.

Backyard can't open a pull request with a proposal by Claude.

## When the app offers it

| Code              | Why the fixed change doesn't work                  | Claude is offered if                                                 |
| ----------------- | -------------------------------------------------- | -------------------------------------------------------------------- |
| `computed_runner` | `runs-on` is an expression, such as a matrix value | the file itself says where each variant runs, and one is plain Linux |
| `name_taken`      | Another job is called `pick`                       | the name `pick-runner` is free                                       |
| `unusual_layout`  | `runs-on` or `needs` is written in an unusual way  | it stands on lines of its own                                        |

For all [other reasons](workflow-setup.md#when-there-is-no-change), no proposal could pass the rules
below, so the app doesn't offer one.

## What is sent, and who pays

Claude Code sends to Anthropic:

- the workflow file as it is on GitHub, and the IDs of the jobs you ticked;
- [Backyard's rules](../desktop/core/src/claude/instructions.md), with the system and the kind of processor
  of your computer;
- your note, if you wrote one;
- what Claude Code adds by itself. In version 2.1.357 that is the path of the empty temporary folder it
  runs in, your system and its version, the shell, the name of the model, and the date. The path can
  contain the name of your user account. It also adds the form that the answer must have.

If the first answer breaks a rule, Backyard sends the same again, and says which rule it was. It never
asks a third time.

It counts towards the plan or account you signed in to Claude Code with. An API key or another provider in
the environment, such as `ANTHROPIC_API_KEY`, would silently take the place of that login, so Backyard
removes these variables for Claude Code. It keeps `CLAUDE_CODE_OAUTH_TOKEN`, which is a login from
your plan, `CLAUDE_CONFIG_DIR` and `CLAUDE_CODE_GIT_BASH_PATH`.

## What Claude can do on your computer

Nothing but answer. The workflow file could contain text that tries to give an AI orders, so Backyard
doesn't rely on Claude to ignore it:

- All tools are off, including those from MCP servers and the browser. So Claude can't read, write or run
  anything.
- Your settings, hooks, plugins, skills, `CLAUDE.md` files and memory are left out. Settings that an
  organization enforces on a computer still apply; Claude Code doesn't let anybody turn them off.
- It runs in a new, empty folder that is deleted afterwards, unless Backyard quits first. The
  question isn't saved as a session.
- Claude Code gets the file through its input, not as an argument that other users of the computer could
  see.
- It ends after 5 minutes, after too much output, when you cancel, tick other jobs or check the repository
  again, and when Backyard quits, together with every process it started.
- What Claude writes is shown as plain text, shortened, and without hidden characters.

Claude Code may still write its own files, such as its settings and logs, to its folder.

## Which proposals you see

Only those that pass fixed rules. Those are code, not AI, and the same ones that check Backyard's own
change:

- GitHub can read the new file, and the [workflow check](workflow-check.md) finds it Ready.
- Only the jobs you ticked changed, and only in `needs` and `runs-on`. Every other line is the same to
  the letter, including comments and blank lines.
- Comments stay next to what they were next to, and `runs-on` stays where it was in the job.
- `needs` only got the `pick` job, as its last entry. An added `pick` job is Backyard's, word for
  word, and comes first. It is called `pick-runner` only if another job already is called `pick`.
- Each variant of a matrix runs where it did before or where `pick` says, and at least one goes there.
  Only `ubuntu-latest` and `ubuntu-<version>` may be given up.
- No changed job can run after `pick` failed, or looks at the results of all jobs in its `needs`.
- What Claude says about each job is what happened to it, and it gives a reason for every change and every
  ticked job that stays. Whether its sentences are right is for you to judge.

If the rules can't tell for sure, they refuse.

They can't tell whether a job works on your machine. Two warnings are therefore always there, whatever
Claude says: jobs may run on another kind of processor than on GitHub, and a last job that only looks for
failed jobs can turn green when `pick` itself fails.

## When there is no proposal

| Code            | Meaning                                                                                            |
| --------------- | -------------------------------------------------------------------------------------------------- |
| `not_installed` | Backyard doesn't find Claude Code                                                                  |
| `not_signed_in` | Run `claude` in a terminal and sign in                                                             |
| `limit_reached` | The limit of your plan is reached. The app shows what Claude Code says about it                    |
| `too_old`       | Claude Code doesn't know an option that Backyard needs. Run `claude update`                        |
| `timed_out`     | It took longer than 5 minutes. Without a network, Claude Code can wait that long, signed in or not |
| `cancelled`     | You cancelled it                                                                                   |
| `broke_rules`   | Two answers in a row broke a rule                                                                  |
| `failed`        | Anything else. The app shows what Claude Code says                                                 |

## For developers

- [`desktop/core/src/claude`](../desktop/core/src/claude) finds and runs Claude Code. `program.rs` has the
  options and says what each is for. `--bare` isn't one of them: it would leave out the login of the
  user's plan.
- `review_setup` in [`desktop/core/src/workflow/setup`](../desktop/core/src/workflow/setup) is the check.
  It uses `compare_setup` and `check_workflow`, so that there is one set of rules. `claude_can_try` says
  whether to offer Claude at all.
- The app keeps the accepted proposals, and the window names one by its `id`. So the window can't hand over a
  text that wasn't checked.
- The tests never start the real Claude Code. A script stands in for it. The awkward workflows are in
  [`desktop/core/tests/workflows`](../desktop/core/tests/workflows), and an answer for each in
  [`proposals`](../desktop/core/tests/proposals).

Claude Code has no codes for most errors, so `output.rs` goes by its texts. A new version could change
them; such an error then shows up as `failed`, with the text.
