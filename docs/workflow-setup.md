# Workflow setup

The app can work out the change that lets jobs of a workflow run on your machine. You tick the
jobs, look at the file before and after, and paste the new file into GitHub's editor yourself. That
needs no new permission. If you want, the app can [open the pull request](pull-request.md) for you
instead, which does need one.

## How it goes

1. On the dashboard, open a workflow file below its repository and tick jobs. A job that can't be
   ticked says why.
2. **Show the change** reads the file on GitHub and shows it before and after, side by side, or one
   below the other in a narrow window. Long stretches without a change are left out.
3. **Copy the new file and open GitHub** copies the whole new file and opens the file in GitHub's
   editor, on the default branch. Select everything there, paste, look at the change under
   **Preview**, and commit it. Once Backyard has an App for it, **Open the pull request for me** does
   this step for you ([opening the pull request](pull-request.md)).
4. Once the change is on the default branch, choose **Check again**. In the
   [setup guide](setup-guide.md) you don't need to: it notices the change by itself.

The app reads the file once more before it copies. If the file changed on GitHub since you saw the
change, it copies nothing and shows the change for the new file. If copying fails, it says so and
doesn't open GitHub.

## What changes

Only this:

- The file gets the `pick` job from [getting started](getting-started.md#2-opt-a-workflow-in), as
  the first job and without `image`. If the file already has a working one, that one is used.
- Each ticked job gets `pick` as one more job in `needs`.
- Each ticked job gets the answer of `pick` as its `runs-on`.

The app edits the text of the file. Order, comments, indentation, quotes and line endings stay as
they are. Before it shows a change, it makes sure that nothing else differs and that the
[workflow check](workflow-check.md) finds the new file Ready. If either isn't so, it shows no
change.

A change can mean more than where a job runs. The app points out two things:

- A job that asks for a certain version, such as `ubuntu-22.04`, gets `ubuntu-latest` on GitHub and
  your image on your machine.
- A job that collects the results of others, often called `all-green`, may not notice that they
  were skipped because `pick` failed. Add `pick` to its `needs` to be sure.

If branch protection requires a ticked job, require `pick` too. The names of your jobs stay the
same, but if `pick` fails, GitHub skips the jobs that wait for it, and a skipped job counts as
passed there. `pick` answers `ubuntu-latest` when anything goes wrong at Backyard, so this is rare.

## When there is no change

Some files need more than these fixed rules. The app then says so. For `computed_runner`,
`name_taken` and `unusual_layout` it can often [ask Claude](claude-proposals.md) for a proposal. You can
always change the file by hand.

| Code                    | Reason                                                                                                      |
| ----------------------- | ----------------------------------------------------------------------------------------------------------- |
| `not_a_workflow`        | GitHub can't run the file                                                                                   |
| `unusual_layout`        | It can't be changed line by line, such as a job in `{ … }` or a file with line breaks that editors hide     |
| `unreadable_characters` | It has characters that aren't UTF-8, which a copy would lose                                                |
| `shared_text`           | The job shares text with another part of the file through a YAML anchor                                     |
| `called_by_others`      | Other workflows can call the file (`workflow_call`), and each of them would have to allow `id-token: write` |
| `name_taken`            | A job that doesn't ask Backyard is already called `pick`                                                    |
| `pick_needs_fix`        | The existing `pick` job has a problem, or its output isn't just the runner that Backyard names              |
| `several_picks`         | There is more than one `pick` job                                                                           |
| `pick_can_be_skipped`   | The existing `pick` job has an `if`, `needs` or `continue-on-error`, so ticked jobs could lack an answer    |
| `nothing_ticked`        | No job was ticked                                                                                           |
| `unknown_job`           | The ticked job is no longer in the file                                                                     |
| `cannot_run_here`       | The job [can't run here](workflow-check.md#jobs-that-cant-run-here)                                         |
| `computed_runner`       | Its `runs-on` is an expression, such as a matrix value                                                      |
| `runs_after_failures`   | Its `if` lets it run after a failure. If `pick` failed, GitHub would have no runner for it                  |
| `looks_at_all_needs`    | It looks at the results of all jobs in its `needs`, and `pick` would become one of them                     |
| `nothing_to_change`     | Every ticked job already goes where `pick` says                                                             |
| `still_has_problems`    | The file would still have problems after the change                                                         |
| `changes_too_much`      | The change would touch more than it should. This is a safety net and isn't expected                         |

## For developers

The rules are pure functions in
[`desktop/core/src/workflow/setup`](../desktop/core/src/workflow/setup):

- `setup_options`: a file's text in, its jobs and whether each can be ticked out.
- `propose_setup`: text and ticked jobs in, the new text or a reason from the table out.
- `compare_setup`: the text before and after and the ticked jobs in, the lines side by side out, or
  the rule that the change breaks. It doesn't care who made the change. `runs-on` of a ticked job
  may also become an expression that sends some variants of a matrix where `pick` says and the others
  where they ran before. It works that out for each variant, and refuses when it isn't sure. Whether the
  new file works is for `check_workflow` to say.

`desktop/core/src/workflow_edit.rs` hands the new file over: clipboard first, then GitHub. The
address needs the default branch, which the worker names along with the
[files](linking.md#reading-a-repositorys-workflows). With an older worker the app opens the page
that shows the file, and tells the user to choose the pencil there.

`desktop/src/features/workflows/before-after.ts` draws two versions of any file next to each other.

The tests run [actionlint](https://github.com/rhysd/actionlint) on every changed sample. Without it
on your machine that test is skipped with a message; on CI it fails.
