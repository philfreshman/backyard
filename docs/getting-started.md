# Getting started

backyard-ci runs your GitHub Actions jobs on your own machine when you trigger them and your
machine is online. Otherwise the jobs run on GitHub's `ubuntu-latest` as usual. Read the
[security model](security.md) before you opt a repository in: jobs you trigger run their code on
your machine.

## 1. Install the desktop app and link a repository

1. Download Backyard and install it:

   | System                                                                 | Download                                                                                                                                                                                                                                           |
   | ---------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
   | Mac                                                                    | [Apple silicon](https://github.com/philfreshman/backyard/releases/latest/download/Backyard-mac-apple-silicon.dmg) (M1 or newer) or [Intel](https://github.com/philfreshman/backyard/releases/latest/download/Backyard-mac-intel.dmg)               |
   | Windows 11, or Windows 10 version 22H2, with an Intel or AMD processor | [Installer](https://github.com/philfreshman/backyard/releases/latest/download/Backyard-windows-x64-setup.exe)                                                                                                                                      |
   | Linux with an Intel or AMD processor (x86-64)                          | [AppImage](https://github.com/philfreshman/backyard/releases/latest/download/Backyard-linux-x64.AppImage) or [.deb](https://github.com/philfreshman/backyard/releases/latest/download/Backyard-linux-x64.deb) for Ubuntu 24.04, Debian 13 or newer |

   [Installing the app](installing.md) has the steps for each system, and explains the warning that
   Windows shows.
2. Start the [desktop app](desktop.md). It lives in the tray. On the first start it opens the
   [setup guide](setup-guide.md), which leads you through everything up to your first job: a
   container engine, GitHub, a repository and its workflow file. The rest of this page says the same
   for doing it from the dashboard.
3. Make sure that a Docker-compatible engine runs (OrbStack, Docker Desktop, Colima, Podman or Docker
   Engine). Then choose **Link repository** on the dashboard. GitHub opens the Backyard CI App's
   install page. Install it on the repositories that may run on this machine.
4. GitHub sends you back to the app, which confirms the link. The repositories appear on the
   dashboard. Details: [linking](linking.md).

Only the person who installed the App counts as the **owner** of those repositories for
backyard-ci. Only that person's runs go to the linked machine.

## 2. Opt a workflow in

On the dashboard, open a workflow file below its repository, tick the jobs that should run on your
machine and choose **Show the change**. The app then copies the changed file and opens GitHub's
editor, where you paste and commit it ([workflow setup](workflow-setup.md)). If the repository has no
workflow yet, the app suggests one ([starter workflow](starter-workflow.md)).

You can also do it by hand. Add a `pick` job and let every other job run where it says:

```yaml
name: CI

on: [push, pull_request]

jobs:
  pick:
    runs-on: ubuntu-latest
    permissions:
      id-token: write # lets the action prove which run is asking
    outputs:
      runner: ${{ steps.pick.outputs.runner }}
    steps:
      - id: pick
        uses: philfreshman/backyard-ci@v1
        with:
          image: ghcr.io/catthehacker/ubuntu:act-24.04 # optional

  test:
    needs: pick
    runs-on: ${{ needs.pick.outputs.runner }}
    steps:
      - uses: actions/checkout@v7
      - run: make test
```

- `pick` itself always runs on GitHub. It takes a few seconds.
- `id-token: write` is required. Without it the action can't prove which run is asking, and
  everything runs on `ubuntu-latest`.
- Any job with `runs-on: ${{ needs.pick.outputs.runner }}` (and `needs: pick`) can run on your
  machine. Jobs with a fixed `runs-on` stay where they are.
- `image` chooses the container image for this run's jobs on your machine. Without it, the image
  set for the repository on the dashboard is used, or else
  `ghcr.io/catthehacker/ubuntu:act-24.04`. The image is pulled as soon as the run is approved.

The dashboard shows next to each repository whether this worked: **Ready**, **Needs a fix** with
the exact problem and its line, or **Not set up**. It reads the default branch, so merge the
change first and then choose **Check again**. It also lists the jobs that can't run on your
machine, such as jobs for macOS or jobs that use `services:`; give those a fixed `runs-on`.
Details: [workflow check](workflow-check.md).

The action's inputs and the reasons it falls back are in the
[action's README](../action/README.md).

## 3. What decides where a run goes

The run goes to your machine (`runner: backyard-<run_id>`) only if all of these hold:

- The repository is linked to a device.
- **You** started the run (`actor`), and **you** triggered this attempt (`triggering_actor`).
  That means a push, a pull request you opened or updated, a manual dispatch or a re-run by you.
- It isn't a pull request from a fork.
- Your machine is online.

In every other case, and on any error, the run goes to `ubuntu-latest`. The `pick` log says why,
for example `Jobs run on ubuntu-latest (device_offline)`.

Once a run is approved, nothing waits for your machine. If the machine goes offline or a job
can't start, the worker cancels the run and starts it again, and the new attempt goes to
`ubuntu-latest` (see [runners](runners.md)).

## 4. Day to day

- The tray icon shows whether the machine is online: its bar is filled when online and hollow when
  offline. Closing the window keeps the app running. `device_paused` means that the app is about to
  [update](updates.md) and finishes its jobs first.
- Settings › Container engine picks the engine. Settings › Images and Settings › Cache show the
  disk space jobs use and free it.
- To stop running on your machine, choose **Unlink** next to the installation on the dashboard
  (this covers all of its repositories), or remove single repositories from the App's
  installation on GitHub. Their runs then go to `ubuntu-latest`.
