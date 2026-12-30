# Security model

backyard-ci runs workflow jobs on your machine. This page says which jobs can get there, what
they can reach once they do, and what the worker keeps about you.

## The short version

- Only runs **you** start and trigger go to your machine. Never runs from forks, and never runs
  someone else started or re-ran.
- That is a check on **who triggered a run, not on who wrote the code**. A run you trigger runs
  the code of the commit it is for, including every commit a collaborator pushed to that branch,
  the workflow file in that commit, and every dependency it installs.
- Each job runs in its own container, which is removed afterwards. It gets no Docker socket and no
  folder of your machine. It can write only to its own repository's cache volumes.
- The worker stores IDs, your device's public key and short-lived run bookkeeping. It never stores
  tokens, runner credentials, code, logs or secrets. Workflow files only pass through it, and logs don't even do that.

## Which runs reach your machine

A run goes to your machine only if the `pick` job asks for it and the worker approves it
([pick](pick.md)):

1. **The run proves who it is.** `pick` sends the run's GitHub Actions OIDC token. The worker
   verifies its signature against GitHub's keys, plus issuer, audience, expiry and the run and
   repository it names. A request from outside GitHub Actions can't pass.
2. **The worker asks GitHub about the run** (as the App, with a token limited to that repository)
   and refuses it unless:
   - the repository is linked to a device, and the run is for that repository;
   - `actor` (who started the run) is the owner, the person who installed the App and linked the
     device. The check uses the numeric user ID, so renaming an account changes nothing;
   - `triggering_actor` (who started this attempt, for example a re-run) is the owner too;
   - it is not a `pull_request` or `pull_request_target` run from a fork. Fork runs don't even get
     an OIDC token, so they fall back before asking;
   - the device is online.
3. **Only approved runs get a runner.** When a job labelled `backyard-<run_id>` is queued, the
   worker creates a single-use just-in-time runner for that label only, and only for an approved
   run. A queued job of a run that wasn't approved (for example a workflow edited to hard-code the
   label) is cancelled.
4. **The device checks again.** Before the job's first step, a hook in the job's container compares
   `GITHUB_RUN_ID`, `GITHUB_REPOSITORY` and `GITHUB_TRIGGERING_ACTOR` with what the worker
   approved, and fails the job on any difference. This matters for **Re-run failed jobs**: that
   re-runs the failed jobs but not `pick`, so the worker relies on the run's earlier approval.
   When someone else starts the re-run, the device refuses the job.

Any error in steps 1 to 3 sends the run to `ubuntu-latest`; it never makes a job wait for your
machine. A job the device refuses in step 4 fails on GitHub instead: it doesn't fall back.

### Who triggered is not who wrote the code

backyard-ci trusts you, not the code. You run other people's code on your machine whenever you
trigger a run that contains it, for example when you:

- push a branch that has a collaborator's commits, or merge a pull request and push the result;
- push to a pull request branch that someone else opened (your push makes you the run's
  `actor`);
- run a workflow whose dependencies (npm, pip, actions…) changed upstream.

Only opt in repositories whose code you would also run with `make test` on your laptop. The
container limits what a job can reach (next section), but it is a container, not a VM: on Linux
with Docker Engine or Podman it shares your machine's kernel. Docker Desktop, OrbStack, Colima and Podman
on macOS and Windows run containers inside a Linux VM.

## What a job can reach on your machine

- **A fresh container per job**, from the run's image, removed when the runner exits. Jobs run as
  the image's user (root in the default catthehacker images), with the engine's default
  isolation and normal network access, like on a GitHub-hosted runner.
- **No Docker socket, no home folder, no bind mounts.** The only mounts are volumes:
  - `backyard-ci-runners`, **read-only**, shared by all jobs. Only a separate container that runs
    nothing but the runner download writes it, so a job can't replace the runner that later jobs
    (of any repository) start.
  - The repository's own cache volumes, read-write, shared only with jobs of the same
    repository.
  - New ones if the image asks for some, as those of databases do. They are removed with the container.
- **Caches are per repository.** Tool cache, package caches and the work folder
  ([caches](desktop.md#caches)) are volumes of one repository, labelled with its name and kind.
  The app refuses to mount a volume whose labels name another repository, so a job can't change
  what another repository's jobs run.
- **Within a repository, caches are shared by all branches.** Unlike `actions/cache`, which keeps a
  pull request from changing the default branch's cache, a job on any branch can change what a
  later `main` job finds in the caches. Clear them in Settings › Cache if a branch may have left
  something behind.
- **Secrets** reach the job the way they reach any self-hosted runner: GitHub sends the job the
  secrets its workflow uses. backyard-ci doesn't see them.
- **The log of a job** can be seen in the app while it runs ([live log](live-log.md)). The app reads it from the
  runner's files in the container, after the runner has replaced the secrets with `***`. One of these
  files is the runner's trace, which also describes the job. The app takes only the steps and their lines out of it.
  As on GitHub, a secret that a step changes before it prints it can stay readable. When the job is over, the app
  [saves the log on your machine](#what-the-app-stores-on-your-machine). It never sends it to the Backyard server or anywhere
  else, and never writes any of it to the app's log or to a problem report. [A test](../desktop/core/tests/job_log.rs)
  checks with a real runner's files that a secret shows as `***`.
- **The runner credential** (the JIT config) goes from the worker to the device over the
  authenticated WebSocket. The device passes it to the container in an environment variable that
  is unset before the runner starts, so it isn't in the steps' environment. A step could still
  read it from the container's init process, but by then it is used up: it works for one job
  only, and this job's runner has already taken it. Neither the worker nor the app stores or logs
  it, also not when the container engine repeats it in an error
  ([below](#the-apps-log-and-problem-reports)).

**The check of [an image that you add](desktop.md#add-your-own-image)** runs a container too, but no job. Nobody knows yet
what is in the image, so the container gets no volumes of Backyard, not even the one with the runner, no environment and no
credentials. An image can ask for volumes itself: the engine then makes new ones, which are removed with the
container. It has the engine's default isolation and network access, like a job. The download of the image can use
[your login to its registry](#logins-for-private-images), but the container doesn't get it.
Its name goes to the registry that it names, and GitHub sees the download of the runner. Nothing about it goes to the
Backyard server.

## Logins for private images

Some images can only be downloaded with a login to their registry. Backyard has none of its own and never asks for a
password. It uses the login that `docker login` or `podman login` left on this machine ([private images](desktop.md#private-images)).

- **When it reads a login:** only after the registry refused an image, or reported its limit for downloads without a login.
  Every download is tried without one first, so for most public images none is read. The same goes for each
  [check for an update](desktop.md#update-an-image). So the system can ask you about the keychain when you open Settings.
- **What it reads:** Docker's `config.json`, in `~/.docker` or the folder that `DOCKER_CONFIG` names. If the engine is Podman, it
  first reads Podman's `containers/auth.json`, in `~/.config` and on Linux also in the session's folder. If one of these files says
  that a credential helper has the login, such as the one for the keychain, Backyard starts that helper and asks it for this one
  registry. The system may then ask you to allow it.
- **Where the login goes:** to your container engine, with the full name of the image, and the engine logs in to the registry
  of the image with it. It doesn't go to the Backyard server or into a container.
- **For which images:** only those that you chose in the app. A job can use it for the default image of its own repository
  and for the images that you added in Settings. A download or an update that you start yourself, and a check for updates while
  Settings shows the images, can use it for every image in one of these places.
  [The nightly update](desktop.md#update-images-at-night) never uses a login, also not for these images.
  Any other image that a workflow names is downloaded without a login, because its steps could read and upload what is in it.
  That includes the default image of another repository, and another version of an image that you chose.
- **What stays:** nothing on the disk. Backyard reads the login again for each download or check that needs it. It keeps the
  password in memory, but only for [the filter](#the-apps-log-and-problem-reports), which hides it if the engine repeats it in an error.
  [A test](../desktop/core/tests/jobs.rs) has an engine that does so, and checks the app's log, its files, the job history, the
  message to the worker and a problem report. The filter doesn't hide your user name at the registry, or a password with
  fewer than six characters.

**A check for updates** tells the registry of each image that Backyard downloaded, apart from those named by their digest, that this
machine has an interest in the image. Your container engine asks, with the name of the image, while Settings shows the images and
at most every six hours if the registry answers. If you turned on
[the nightly update](desktop.md#update-images-at-night), it also asks once a night, without a login. Nothing
about it goes to the Backyard server, and the answer is only kept in memory.

**These rules are about downloads, not about who can run a job in an image.** A workflow in any repository that you linked can
name an image that is already on your engine, also a private one, and its steps can then read what is in it. An image that you added
in Settings can also be downloaded with your login by all of these workflows. So while a private image is on the engine or in
the list, each of them can get at it.

## Your device's identity

The app creates an Ed25519 key pair on first start and keeps the private key in the OS keychain.
The device ID is the SHA-256 of the public key. Linking, unlinking and every connection are signed
with the key, and connections answer a fresh challenge, so a device ID can't be used without the
key ([linking](linking.md), [device connection](device-connection.md)).

A Mac asks you before another program may read the key. Windows and most Linux desktops don't: there, any
program that runs under your account can. A job can't, because it gets
[neither your files nor the keychain](#what-a-job-can-reach-on-your-machine).

## Which files Backyard reads

The dashboard shows whether a repository's workflows can use your machine
([workflow check](workflow-check.md)). For that the worker reads the files in
`.github/workflows/` of the default branch.

It also lists the names in the main folder, so that the app knows which language the repository uses. It
tells the app only which files from [a fixed list](../worker/src/github/project-files.ts) it found, such as
`Cargo.toml` or `yarn.lock`, and nothing about any other file.

If the repository has a workflow, the worker reads no file in the main folder. Only if there is none, it reads
one, `package.json`, to suggest a [first workflow](starter-workflow.md) with the right test script and
package manager. It passes on its text unless it is larger than 256 KiB. It reads nothing else in the
repository.

For all of this:

- Only the device the repository is linked to can ask, with a request signed for that one
  repository. The check happens before GitHub is asked.
- The token the worker uses is limited to that repository and to reading contents.
- The files only pass through: the worker neither stores nor logs them, and the app keeps only
  the result of the check, in memory. A change that you asked for stays in the window while it is
  shown.
- Neither the worker nor the Backyard CI App can write to your files. The app copies a changed
  workflow to the clipboard when you ask for it, and you commit it on GitHub yourself
  ([workflow setup](workflow-setup.md)). A first workflow goes to GitHub's page for a new file in the
  address that your browser opens, so it is in the browser's history. It holds the suggested file and
  the names of the repository and its branch, and no text from your files. The next section is the one
  exception.

Like every request to the worker, the files are readable to the worker while it handles them, and
so to whoever runs it. The App's Contents permission itself covers all files of the repositories
it is installed on.

## Logs of runs on GitHub

The app can show the [logs of runs that went to GitHub](live-log.md#logs-of-runs-on-github). It has no access to GitHub, so
it asks the worker where a log is, and downloads it from there itself.

- **Only the device the repository is linked to can ask**, with a request signed for that one run or job. The
  worker checks this before it asks GitHub, and its answer doesn't tell others whether the repository exists.
- **The token the worker uses** is limited to that repository and to reading runs.
- **The log never goes through the worker.** The worker passes on the names, results and times of the jobs and their
  steps, and the address of the log. It stores and logs none of it.
- **The address works like a password for this one log.** Whoever has it can read the log without a login while it is
  valid: a minute according to GitHub, and about ten minutes in the addresses that we saw. So whoever runs the worker could read a
  log with it, as the App's Actions permission would let them anyway. The app never shows or saves the address. The part that
  gives access counts as [a secret that the app knows](#the-apps-log-and-problem-reports).
- **The app opens only GitHub's addresses:** encrypted ones on `*.blob.core.windows.net` or
  `*.actions.githubusercontent.com`, the servers that
  [GitHub names for logs](https://docs.github.com/en/actions/reference/runners/self-hosted-runners#accessible-domains-by-function).
  The first are Microsoft's storage servers, where others can have files too. So a worker that somebody took over could show
  you a false log, but can't make the app reach into your network. The app follows no redirects, sends
  the server nothing but the address, and stops after 200 MB or five minutes.
- **The log stays in memory** and is gone when you quit, unless you export it. The app hides the same secrets
  in it as in a [saved log](#what-the-app-stores-on-your-machine), and shows it as plain text.

## If you ask Claude for a change

This is optional, and only happens after a click that follows a full view of what is sent
([proposals by Claude](claude-proposals.md)).

- The workflow file, the jobs you ticked, Backyard's rules, the kind of your computer and your note go to
  Anthropic, through the Claude Code that you installed and signed in to. Backyard's server isn't involved.
- Backyard never reads or stores that login.
- Claude gets no tools and none of your settings, so text in a workflow file can't make it do anything on
  your computer.
- Its answer is only shown if fixed rules find that nothing changed but where the ticked jobs run. You
  still commit it yourself.

## If the app opens pull requests for you

This is optional and off until you sign in for it ([opening the pull request](pull-request.md)). It
uses a second GitHub App, so nobody else is asked for more access.

- The sign-in can **write to all files** of the repositories you chose for that App, including
  workflows, as far as you can write there yourself. Choose only the ones you need it for.
- It is only on your machine, in the OS keychain. The worker never gets it, and there is no private
  key or client secret for that App, neither on the worker nor in the app. So a break-in at Backyard's
  server gives no write access to anybody's code.
- Whoever can read your keychain while you are signed in could use it: an access token works for 8
  hours, and it can be renewed for up to 6 months at a time. **Settings › Pull requests › Sign out** removes
  both from the keychain and asks GitHub to revoke them.
- A job can't reach it: jobs get no folder of your machine and no keychain.
- A workflow can do whatever its file says, so whoever has this sign-in could also change what runs on
  your machine. The checks above still apply to such a run.
- The pull request's own run should count as started by you. So the jobs you ticked can run on your
  machine before you merge the change.
- Whoever controls the GitHub account that owns the App could create a private key for it later, and
  with it write to every repository the App is installed on. Uninstall the App when you no longer use
  it.

## Updates of the app

The app [updates itself](updates.md), so whoever can sign an update can run code on your machine.

- An update is installed only if it was signed with the project's update key. The app has the public half
  built in. A break-in at Backyard's server or a changed file on GitHub isn't enough.
- Someone who can change the files of a release, but doesn't have the update key, can't install their own
  code or an older version. They can hide a new version, change the text about it, or offer another
  newer version that the project really signed, such as one that was withdrawn.
- The private half is a secret of the repository's `release` environment. Only runs for a version tag can
  use it, so whoever can push such a tag can release an update.
- On a Mac, the app inside is also signed with the project's Developer ID and checked by Apple.
- On Windows and Linux the update key is the only signature. The first download has none, so
  [check it](installing.md#check-a-download).
- If you want to decide about each version yourself, turn off **Settings › Updates › Install updates
  automatically**.

## The app's log and problem reports

The app keeps [a log](desktop.md#the-apps-log) on your machine, and can save a
[problem report](desktop.md#problem-report) with that log as a file. It sends neither of them anywhere.
You see the whole report before it is saved, and decide whom you give it to.

Both can have error messages of the container engine, the system, a server or Claude Code, and those can
repeat what they were given. So every message goes through the same filter before it is written, and a report goes
through it once more:

- **What the app knows is secret** is remembered at the moment the app gets it, and replaced wherever it
  turns up: the device key in every usual spelling, the runner credential of each job, the tokens for
  pull requests, the codes of a sign-in and of a link, the password or token of [a login to a
  registry](#logins-for-private-images), and what gives access in the address of a log on GitHub. This also works if one is cut off, broken into
  lines or escaped, as long as fifteen of its letters and digits follow each other. Up to three characters
  can stay at each end of such a piece.
- **What looks like a secret** is replaced too: tokens of GitHub, Docker and GitLab, long codes, private keys,
  passwords in addresses, everything after the `?` of an address, email addresses, and any value that is
  called a token, a secret, a password or the like. This also hides some harmless text.
- **Your home folder** is written as `~`. A report also replaces your user name.

[A test](../desktop/core/tests/problem_report.rs) puts secrets into such errors and into the settings, and
checks that no piece of them is in the log or in a report.

The filter can't know a secret that looks like an ordinary word and that Backyard has nothing to do with. Read a
report before you publish it.

The log itself has the names of your repositories, but not those of branches, workflows and jobs. A report
only has the repositories if you want that, and nothing from the [job history](desktop.md#job-history). With
your settings, it has the names of the images that you chose for repositories or added to the list.

## What the worker stores

All state lives in Durable Objects of the worker.

| Where                        | What                                                                                 | How long                                    |
| ---------------------------- | ------------------------------------------------------------------------------------ | ------------------------------------------- |
| `LinkRegistry`               | Per installation: installation ID, device ID, owner's numeric user ID                | Until unlinked or the App is removed        |
|                              | Per device: its public key                                                           | Kept                                        |
|                              | Pending links: installation ID, owner's user ID, expiry                              | 10 minutes, or until confirmed              |
| `DeviceSession` (per device) | Approved runs: run ID, repository, login of who triggered it, image                  | 24 hours (the image is used 10 min)         |
|                              | Jobs on the device: installation ID, repository, run ID, job ID, attempt, start time | Until the job finishes                      |
|                              | Jobs handed to the device whose result is still to come: job ID                      | Until the result arrives, 7 days at most    |
|                              | Results of those jobs: run ID, job ID, attempt, conclusion, start and end time       | Until the app confirms them, 7 days at most |
|                              | Runs that went to GitHub: run ID, attempt, repository, file name, reason, time       | Until the app confirms them, 7 days at most |
|                              | When the device went offline                                                         | Until it is back                            |
|                              | That the device takes no new runs because it is about to update                      | 5 minutes, or until it disconnects          |
| `RunRecovery` (per run)      | Installation ID, repository, run ID, attempt, why and how far it is re-run           | 24 hours after it finished                  |

When a run of a linked repository goes to GitHub instead, the worker tells the linked device the run
ID, the attempt, the repository, the reason and the time, and keeps that until the app confirms it. For the owner's
own runs it adds the name of the workflow's file, such as `ci.yml`, but not for a pull request from a fork, where a
stranger may have chosen that name. It doesn't say who started the run, and a
run that someone else started is only a number ([pick](pick.md#telling-the-device)). It doesn't use GitHub's own
name for a run, because a workflow can put a person's name into it.

For a job labelled `backyard-<run_id>` the worker passes on the job's name, workflow, branch and commit, when it
ran, and GitHub's result, such as `failure`. It doesn't store the names: a result that waits for a device that is
offline has only IDs, the conclusion and times ([kept messages](device-connection.md#kept-messages)).

When a job ends on your machine, the app tells the worker the run ID, the job ID, whether the job started and
succeeded, and in a sentence how it ended. If something went wrong, this has the error, for example of the container
engine, after [the same filter](#the-apps-log-and-problem-reports) as the app's log: without what is or looks like a
secret, and with `~` for your home folder. It may still name an image, or a folder outside your home folder. The worker
uses only the IDs and whether the job started. It neither stores nor logs the sentence.

The worker **never stores**: OIDC tokens or installation tokens (used for one request), JIT
runner configs, your email, repository contents, workflow logs or their addresses, or secrets. The only login it
stores is the triggering actor's, which the device needs for its own check. Errors go to the
worker's Cloudflare log with the run ID, job ID or repository and the error message.

The worker's own secrets (the App's private key, webhook secret and OAuth client secret) are
Worker secrets set by whoever deploys it ([GitHub App](github-app.md)).

## What the app stores on your machine

- The device's private key, in the OS keychain.
- If you signed in to [open pull requests](pull-request.md): the tokens for that and your GitHub login,
  in the OS keychain too, until you sign out.
- In the app's data folder: `links.json` (linked installations and their repositories),
  `settings.json` (engine, default image per repository, whether updates install by themselves, whether images are updated at night,
  the [maximum for images and caches](desktop.md#disk-space-limit),
  which repositories send notifications, for how long logs stay, the names of the images that you added,
  the names of at most 500 repositories for which you dismissed the suggested image),
  `update.json` (the update that is being installed, or that failed), `images.json` (images the app downloaded, with their IDs,
  for you or for a job, and on which engine, so [it only ever removes those](desktop.md#which-images-backyard-may-remove),
  when a job last started in each, when the app first saw each, and the IDs of old versions that [an update](desktop.md#update-an-image) replaced and that
  are still to be removed, and when the last nightly update was), `caches.json` (the names of the [cache volumes](desktop.md#caches),
  at most 1000 on each of at most 10 engines, with their repository and when a job last started with each or when the app first saw it) and `guide.json` (the [setup guide](setup-guide.md)'s repository,
  and whether a first job ran).
- In the same folder, `jobs.json`: the [jobs that came to this machine](desktop.md#job-history) in the last 90
  days, at most 1000. For each job its repository, workflow, name, branch, commit, IDs, times and result, the image
  that it ran in, and why it didn't start or was moved to GitHub if so. Also the runs that went to GitHub in that time, at most 500, with
  what the worker says about them. No secrets (the reason why a job didn't start goes through
  [the same filter](#the-apps-log-and-problem-reports) as the app's log) and not who started it. A file that couldn't be read
  stays there as `jobs.unreadable.json` until you delete it.
- In the folder `logs` there, the [logs of the jobs](live-log.md#saved-logs), one file per job, for 14 days or as long as
  you choose, and at most 500 MB. **Settings › Saved logs** deletes all of them at once. They have what the steps
  printed, with secrets as `***` where the runner has replaced them. Backyard also takes out the secrets that only the app
  knows, such as its own tokens and the runner credential, also if a step prints them in several lines. A few characters at
  the ends of one can stay. Nothing else is taken out, not even what looks like a secret, because that would
  damage logs. Only your user can read the files, and they aren't encrypted. Backups of your home folder
  contain them, also after the app has deleted them.
- A log that you **export** goes through the same filter. The file is where you save it, only your user can read it, and
  the app never deletes it.
- The [summary of a failure](live-log.md#summary-of-a-failure) isn't stored, only copied to the clipboard when you
  press its button. It is meant for others, so it goes through the filter of the
  [app's log](#the-apps-log-and-problem-reports), which also hides what only looks like a secret. The window shows the
  text that is copied. The filter can't know a secret of your workflow that looks like an ordinary word and that the
  runner hasn't replaced, so read the text before you share it. The app doesn't send it to an AI assistant or anyone else.
- [Notifications](desktop.md#notifications) are handed to your operating system, which can show them on a locked
  screen and keeps them in its notification center. They have the job's name, how it ended and the repository,
  never anything from a log. Nothing is sent over the network for them.
- Also there, `backyard.log` and `backyard.old.log`: the [app's log](#the-apps-log-and-problem-reports), of
  at most 512 KB each.
- Images and volumes on your container engine, which Settings shows and clears.
