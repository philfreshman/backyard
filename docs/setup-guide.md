# Setup guide

The app opens this guide on its first start. It leads from a fresh install to the first job on your
machine, in five steps. The app ticks each one off by itself, so there is no "check now" button.

## The steps

| Step             | Done when                                                                    | How the app notices                                                                                          |
| ---------------- | ---------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------ |
| Container engine | an engine answers                                                            | asks every 3 seconds, then every 30 to see that it still runs                                                |
| GitHub           | an installation of the App is linked                                         | GitHub sends you back to the app                                                                             |
| Repository       | one is chosen; a single one is chosen for you and stays so if you link more  | your click; asks for the list again (5 to 60 seconds apart) while it is empty                                |
| Workflow file    | one workflow file on the default branch is **Ready**, or a run was sent here | reads the files after 15, 30, 60 and 120 seconds, then every 5 minutes, and when you come back to the window |
| First run        | a job has started on this machine                                            | the worker and the job's container tell the app                                                              |

The current step is the first one that isn't done. The app saves no step number: it works the step out
from what it finds. So a restart continues at the same step, and an engine that stops halfway brings
you back to the first one. It has to miss two questions in a row, since a busy engine can miss one.
After the first job all five stay done.

Reading workflow files costs GitHub requests, so the app asks less and less often. It asks nothing at
all once the guide is finished, while another page is open, or while the window is closed or hidden.

## Container engine

The guide says what an engine is for and lists the ones for your system. **Get …** opens the maker's
install page in the browser. The app installs nothing itself.

An engine that is installed but not running gets a **Start …** button. The app starts it only when you
click:

| Engine                   | What the button does                                                                             |
| ------------------------ | ------------------------------------------------------------------------------------------------ |
| OrbStack, Docker Desktop | opens the app (on Linux: `systemctl --user start docker-desktop`)                                |
| Colima                   | `colima start`, if it ran before                                                                 |
| Podman                   | `podman machine start`, if there is a machine (on Linux: `systemctl --user start podman.socket`) |

Some starts are shown as a command for your terminal instead: the first `colima start` and
`podman machine init --now`, because they download a virtual machine, and
`sudo systemctl start docker`, because it needs your password.

If Settings names one engine and that one doesn't answer, the guide offers to use any engine that runs.

## The default image

Jobs need the [default image](desktop.md#images), a download of about 590 MB. The app starts it as
soon as an engine answers and shows how far it is while you go on with the steps. Only layers that
aren't on disk yet count.

If the download fails, the guide says why, checks the engine and tries again after 30 seconds, then
less often, up to every 5 minutes. After quitting halfway it starts again when the guide is open. Most
engines keep the layers that were finished.

A first job that arrives earlier waits for the image. If it hasn't started within 10 minutes, GitHub
takes over ([runners](runners.md)).

## Workflow file

This is the [workflow setup](workflow-setup.md) of the dashboard. You commit the change on GitHub
yourself, and the guide goes on once it is on the default branch.

If the app [opened the pull request](pull-request.md) for you, the guide reminds you to merge
it. It doesn't hear when you close it. Its own run should count as started by you, so your first job may
run here before you merge. The guide then goes on, and reminds you once more at the end. It forgets the
pull request when the app quits.

A repository without any workflow has no jobs that could run here. The guide then suggests one that
fits the repository ([starter workflow](starter-workflow.md)) and opens GitHub with the file filled in.
You can also choose one of GitHub's own; the guide then shows what to change in it.

## First run

Committing the workflow file is a push, so it usually starts the first run. The guide shows live:

- that a run is coming, that its job arrived, that it runs, and how it ended;
- why a run went to GitHub, for example because someone else started it ([pick](pick.md));
- why a job that was meant for this machine couldn't start here.

The step is done when a job really started here, also if it fails later: then its own steps are the
problem, not the setup. A job from any linked repository counts.

The app can't explain a run that never asked Backyard, for example because the `pick` job failed or the
workflow has no trigger for that push. Of a run that asked while this machine was offline it hears once the
machine is back. **Nothing happens?** says where to look.

### With an older server

The app and the worker are updated separately. A worker names what it can tell in its `ready` message
([device connection](device-connection.md)). With an older one, the guide still notices a job that
reached this machine, and says that it can't tell why a run went to GitHub or whether a job passed.

## Leaving and coming back

- **Finish later** closes the guide. The dashboard then offers **Continue setup** and **Dismiss**, also
  after a restart.
- Quitting without **Finish later** opens the guide again on the next start.
- **Setup guide** in the sidebar opens it any time.
- Someone who had linked a repository before the guide existed starts with the dashboard as usual.

`guide.json` in the app's data folder keeps whether the guide is shown, the chosen repository, and
whether a first job ran. Runs themselves are not saved.

## For developers

- [`guide-steps.ts`](../desktop/src/features/guide/guide-steps.ts) works out the current step, and
  [`polling.ts`](../desktop/src/shared/polling.ts) repeats requests.
  [`guide-progress.ts`](../desktop/src/features/guide/guide-progress.ts) keeps what the guide knows and asks for
  news, and [`guide.ts`](../desktop/src/features/guide/guide.ts) draws the page from it, with one file per step
  next to it.
- [`desktop/core/src/guide.rs`](../desktop/core/src/guide.rs) keeps what is saved.
  [`runs.rs`](../desktop/core/src/runs.rs) follows the latest runs in memory; a job history can build
  on it.
