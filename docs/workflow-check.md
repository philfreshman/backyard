# Workflow check

The dashboard shows for every linked repository whether its workflows can use this machine. The
check only reads. The app can also work out the change that a file needs
([workflow setup](workflow-setup.md)).

## What it says

| State           | Meaning                                                                                                        |
| --------------- | -------------------------------------------------------------------------------------------------------------- |
| **Not set up**  | No workflow has a `pick` job, so everything runs on GitHub. A repository without any workflow is told apart.   |
| **Needs a fix** | A workflow is meant to use Backyard but something in it keeps that from working, or GitHub can't run the file. |
| **Ready**       | At least one workflow sends jobs where its `pick` job says, and no workflow has a problem.                     |
| **Not checked** | The files could not be read, or one was left out and the others have no problem.                               |

Ready says nothing about whether the machine is online or who started a run. The worker decides
that for every run ([pick](pick.md)).

### Jobs that stay on GitHub

A workflow is Ready even if some of its jobs always run on GitHub. A release job on macOS or a
deployment that shouldn't touch your machine is a choice, not a mistake. So once at least one job
follows `pick`:

- a job with a fixed `runs-on` that doesn't name `pick` in `needs` is fine and listed as
  "always runs on GitHub";
- a job that names `pick` in `needs` but has a fixed `ubuntu-…` in `runs-on` is a problem: it
  waits for the answer and then ignores it. The exception is a job that also waits for other jobs
  and whose `if` uses `always()`, `cancelled()` or `failure()`: it only collects their results.

If there is a `pick` job and no job follows it, every job that could run on your machine is a
problem.

The same goes for whole files: in a Ready repository, a workflow without a `pick` job is listed
as Not set up and doesn't change the state of the repository.

## Problems

| Code                  | Problem                                                                                  |
| --------------------- | ---------------------------------------------------------------------------------------- |
| `invalid_yaml`        | The file isn't valid YAML, or uses YAML that GitHub refuses (see below)                  |
| `not_a_workflow`      | `on` or `jobs` is missing                                                                |
| `no_runs_on`          | A job has neither `runs-on` nor `uses`                                                   |
| `unknown_need`        | A job names a job in `needs` that isn't there, so GitHub refuses the whole file          |
| `circular_needs`      | A job waits for itself, directly or through other jobs, so GitHub refuses the whole file |
| `no_pick_job`         | No job runs `philfreshman/backyard-ci`                                                   |
| `no_id_token`         | The `pick` job lacks `id-token: write`, on the job or on the workflow                    |
| `no_runner_output`    | The `pick` job doesn't pass on the `runner` output of its step                           |
| `nobody_asks_pick`    | There is a `pick` job, but no job that uses its answer or could use it                   |
| `no_needs_pick`       | A job uses the answer of `pick` but doesn't name it in `needs`                           |
| `fixed_runs_on`       | A job could run on your machine but has a fixed `runs-on`                                |
| `missing_braces`      | A job names the answer of `pick` without `${{ }}` around it, so no runner ever fits      |
| `unknown_output`      | A job asks `pick` for an output that doesn't name the runner                             |
| `extra_runner_labels` | A job asks for more labels than the answer of `pick`, so no runner ever fits             |
| `cannot_run_here`     | A job goes where `pick` says, but can't run on your machine for one of the reasons below |

GitHub refuses a second document in the file, merge keys (`<<`), and two keys that differ only in
upper and lower case, although all three are valid YAML.

A job goes where `pick` says only if its `runs-on` can result in the answer. One that only looks at
it, such as `${{ needs.pick.outputs.runner == 'ubuntu-latest' && 'a' || 'b' }}`, doesn't.

A job counts as the `pick` job because of the action it runs, not because of its name. A job
called `pick` that does something else is an ordinary job.

## Jobs that can't run here

| Code                | Reason                                                                                                                       |
| ------------------- | ---------------------------------------------------------------------------------------------------------------------------- |
| `macos`, `windows`  | The job needs macOS or Windows. Jobs here run in a Linux container.                                                          |
| `services`          | It uses `services:`, which needs a Docker socket. Jobs here get none ([security](security.md)).                              |
| `container`         | It uses `container:`, for the same reason                                                                                    |
| `docker`            | It runs Docker: a `docker/…` or `docker://` action, or a `docker` or `podman` command                                        |
| `reusable_workflow` | It calls another workflow, whose jobs choose their own runner, and doesn't pass on the answer of `pick`                      |
| `special_runner`    | It needs an ARM, larger, self-hosted or grouped runner, or any label but `ubuntu-latest` and versions such as `ubuntu-24.04` |
| `unknown_runner`    | Its `runs-on` is an expression the check can't work out                                                                      |

A Docker step doesn't count if its `if` looks at `runner.environment` or at the answer of `pick`,
as it can then be left out on your machine.

With a matrix, a job can run here if at least one variant can. The other variants are listed with
their reason.

## What it can't see

- Only the default branch is checked. A run uses the workflow of its own commit.
- An action or a script in the repository that uses Docker on its own isn't noticed.
- On a Mac with Apple silicon, jobs run on its ARM processor, while `ubuntu-latest` has an Intel or AMD
  one. A job that needs a program made only for those isn't noticed, and can fail on such a Mac.
- The workflow behind a reusable workflow isn't read.
- Entries under `exclude` in a matrix are ignored, so a variant that never runs still counts.
- Only what matters for Backyard is checked. GitHub can refuse a file for other mistakes, such as a
  misspelled key.

## How the files get to the app

The app asks the worker ([route](linking.md#reading-a-repositorys-workflows)), which reads
`.github/workflows/` with a token that can only read that repository's contents, and passes the
files on without storing them. It also says which files of a fixed list are in the main folder. From these
the app knows the language, for [an image that fits](desktop.md#the-image-that-fits-a-repository) and, if there is no
workflow, for a [starter workflow](starter-workflow.md). The app checks the files in memory and keeps only the result, until it
is closed. A change that you asked for stays in the window while it is shown.

The app checks the first 25 repositories when the dashboard is first shown. **Check again** repeats the check, for
example after you changed a workflow.

## For developers

The check is the pure function `check_workflow` in
[`desktop/core/src/workflow`](../desktop/core/src/workflow): text in, state, problems and jobs
with the codes above out. `check_repository` sums up all files of a repository. Everything that
judges a workflow should use them, so that there is one set of rules. The sentences for the codes
are in `desktop/src/features/workflows/workflow-texts.ts`.

[`desktop/core/tests/workflows`](../desktop/core/tests/workflows) has a sample workflow for each
kind of problem.
