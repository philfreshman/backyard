# Desktop app

The desktop app (`desktop/`) links repositories to this machine and keeps it online for the
worker. Closing the window keeps it running in the tray; **Quit** in the tray menu stops it. It
[updates itself](updates.md) when no job is running.

## First start

The app creates the device's Ed25519 key and stores its secret in the OS keychain (macOS
Keychain, Windows Credential Manager, Secret Service on Linux) under the service
`dev.backyard-ci.desktop`, entry `device-key`. The key never leaves the machine; the worker only sees the public key
and the device ID derived from it (see [linking](linking.md)).

It then opens the [setup guide](setup-guide.md), which leads to the first job on this machine. The
sidebar opens it again any time.

## Linking a repository

1. **Link repository** opens the App's GitHub install page with a fresh random `state`.
2. After installing, GitHub sends you to the worker, which redirects to
   `backyard-ci://linked?…`. The OS hands that link to the running app (single instance).
3. The app accepts the link only for a `state` it generated in the last 30 minutes, and each
   `state` once. It then confirms the link with its device key and lists the installation's
   repositories.

On start the dashboard asks the worker about every link and drops the ones that were uninstalled
or moved to another device. **Unlink** removes a link on the worker and on this machine.

Links are cached in `links.json` in the app's data folder; the worker is the source of truth.

Next to each repository the dashboard shows whether its workflows can use this machine, with the
exact problem if they can't ([workflow check](workflow-check.md)). It can also work out the change
a workflow needs and copy the new file for GitHub's editor ([workflow setup](workflow-setup.md)), [ask your own Claude Code](claude-proposals.md) where that isn't enough, or [open the pull request](pull-request.md) if
you signed in for that. The tokens for it are in the keychain entry `pull-request-tokens` of the same
service. For a repository without a workflow it suggests one ([starter workflow](starter-workflow.md)).

## Online status

The app keeps the WebSocket from [device connection](device-connection.md) open, pings every
20 seconds and reconnects with backoff (1 s doubling to 60 s). The tray and the dashboard show
**Online** once the worker has accepted the challenge. A device that was never linked can't
connect (the worker answers `404`) and stays offline.

The tray icon is the app icon's prompt, `>▮`. Its bar is filled while the device is online and
hollow while it is offline. On macOS the system colours it to suit the menu bar; on Windows and
Linux it is sky blue. It is drawn in `desktop/core/src/tray_icon.rs`, so there are no image files
for it.

## Container engine

Jobs run on a Docker-compatible engine. **Settings → Container engine** lists the engines the
app looks for, marks the ones it found, and checks the one in use by asking it for its version
(shown as **Connected** or **Not reachable** with the reason).

Sockets it looks for, in this order:

- **OrbStack** (macOS): `~/.orbstack/run/docker.sock`
- **Docker Desktop**: `~/.docker/run/docker.sock` (macOS), `~/.docker/desktop/docker.sock`
  (Linux), `\\.\pipe\dockerDesktopLinuxEngine` and `\\.\pipe\docker_engine` (Windows)
- **Colima**: `~/.colima/default/docker.sock`, `~/.config/colima/default/docker.sock`
- **Podman**: `~/.local/share/containers/podman/machine/podman.sock` and `…/machine/qemu/podman.sock`
  (macOS), `$XDG_RUNTIME_DIR/podman/podman.sock`, `/run/podman/podman.sock` (Linux),
  `\\.\pipe\podman-machine-default` (Windows)
- **Docker Engine** (Linux): `/var/run/docker.sock`

**Automatic** (the default) uses the first engine in that order that answers. A stopped engine can
leave its socket behind, so a socket alone isn't enough. The app looks again for each job, and a job
stays on the engine it started on. An engine that runs Windows containers counts as not reachable,
because jobs need Linux ones. Picking an engine uses its
socket; **Custom socket** takes any path, e.g. a Podman machine socket elsewhere or a remote
engine forwarded to a local socket. The choice is saved in `settings.json` in the app's data
folder.

Settings only chooses between engines. The [setup guide](setup-guide.md#container-engine) also helps to
install one, or starts one that isn't running.

The app speaks Docker API 1.41 (Docker 20.10), which all of these engines accept. An engine
refuses clients that ask for a newer API than its own, so the newest version is not used.

## Images

Each job runs in a container image, chosen in this order:

1. the `image` input of the `pick` step (passed on by the worker, see [pick](pick.md));
2. the repository's default image, set next to the repository on the dashboard;
3. `ghcr.io/catthehacker/ubuntu:act-24.04`, an Ubuntu 24.04 image with the tools `ubuntu-latest`
   jobs usually expect (`ghcr.io/catthehacker/ubuntu:full-24.04` is suggested for more).

When `pick` approves a run the worker sends `prepare`, and the app pulls that image right away,
so the job doesn't wait for it. A run or a job doesn't pull an image again that is already on disk, also if
the registry has a newer version of it: that takes [an update](#update-an-image). An approved run starts no second
download of an image that is already on its way. A reference without tag or digest means `:latest`.

The [setup guide](setup-guide.md#the-default-image) downloads the third one before the first run.

### The image that fits a repository

The dashboard can offer one of [the ten images](#images-to-choose-from) for a repository, such as `golang:1` for a
project with a `go.mod`. **Use** saves it as the default image. **Dismiss** hides the offer for this repository for good,
also if its language changes. Nothing changes without one of these clicks. To go back after **Use**, clear the field and
save.

| Language                 | Found by                                         | Image      |
| ------------------------ | ------------------------------------------------ | ---------- |
| JavaScript or TypeScript | `package.json`                                   | `node:lts` |
| Python                   | `pyproject.toml`, `setup.py`, `requirements.txt` | `python:3` |
| Ruby                     | `Gemfile`                                        | `ruby:4`   |
| Go                       | `go.mod`                                         | `golang:1` |
| Rust                     | `Cargo.toml`                                     | `rust:1`   |

There is no offer if:

- the repository has a default image, or a `pick` step in one of its workflows names an `image`, also with an expression;
- the main folder has files of several of these languages, because the default image applies to all jobs, or of none;
- a workflow file was too large to read or isn't YAML that GitHub accepts, as it may be the one that names an image;
- a job uses `actions/setup-python` (for `python:3`) or `ruby/setup-ruby` (for `ruby:4`), because these actions
  probably don't work in those images. For a repository without a workflow, this holds for the
  [suggested one](starter-workflow.md), so Python and Ruby get no offer there. An action that is only used inside a reusable
  workflow or a composite action isn't noticed;
- the last [workflow check](workflow-check.md) failed, or the worker didn't say which files are in the main folder. An
  older worker never says it for a repository with a workflow.

Jobs that need a tool that the image lacks fail after **Use**. Backyard doesn't look at what the steps need.

`settings.json` keeps for which repositories you dismissed an offer, for the last 500. The offer can come back if the
repository is renamed, or if a version of the app that doesn't know this list yet saves a setting.

### Images to choose from

**Settings → Images** lists ten images from the start: the default one, and one each for Python, Node.js, Go,
Ruby, PHP, Java, Rust, .NET and browser tests. They are in `desktop/core/src/image_catalogue.rs`. Each is
**Not downloaded**, **Downloading** or **Ready to use**. To let jobs run in one, set it as the repository's
default image or in the workflow, as above. The dashboard suggests the same ten there and
[those that you added](#add-your-own-image), and takes any other name as well.

- **The size** is shown before the download. It is what has to be downloaded, for the kind of processor that
  the engine has, and only roughly: it changes with every new version of the image. Layers that are already
  on disk aren't downloaded again. Unpacked, an image takes more space.
- **Cancel** stops a download that you started. You can start it again at any time; most engines keep the
  layers that were finished. A download for a job or the setup guide is shown, but can't be cancelled here.
  A job asks for its image itself, so it gets it even if you cancel your own download of the same image.
- **If a download fails**, because the engine stopped, the network is gone or the disk is full, the image says
  why until you try again or the image is there. Neither that nor quitting the app starts it again by itself.
- **Another engine** has its own images. A download goes on when you switch, but is only shown for the engine
  it runs on.

Before a release, [every one of them has to run a real job](releasing-app.md#make-a-release) on Intel and on
ARM. One that fails is replaced.

### Add your own image

Under the list, **Check and add** takes the name of any other image, also of [a private one](#private-images). The image
joins the list only if a job can start in it. To find that out, Backyard downloads it and runs one container in it, named
`backyard-ci-image-check`, which gets no volumes and no environment from Backyard. If the image itself asks for volumes,
the engine makes new ones, which are removed with the container. There it does what a job does until the runner
starts:

1. The image has to run as root, and to have `curl` and `tar`. If its `tar` is the one of GNU, it also needs `gzip`.
2. `curl` has to reach github.com. For that the image needs certificates, usually from the package `ca-certificates`.
3. GitHub's runner is downloaded into the container and has to say its version. In images based on Alpine it doesn't
   start.

This takes some minutes, since the runner has about 200 MB, and is downloaded again for every check. **Cancel** ends the
download of the image as well as the container. After 15 minutes the container is ended in any case. It is removed however
the check ends. If Backyard is closed or crashes during a check, the container stays until the next check.

- **If the image is refused**, the window says why. An image that doesn't exist and one that needs a login look the same
  to Backyard, because registries don't tell which it is. So it names the registry and the
  [command that logs in to it](#private-images). A refused image stays on the engine. If Backyard downloaded it,
  it is listed under **Downloaded by Backyard**, where you can delete it.
- **If the check couldn't be done**, because no engine or not GitHub answers, for example, that is no verdict about the image.
  It isn't added, and you can try again.
- **An added image** is shown by its name and without a size. It can be downloaded like the others, and the dashboard
  suggests it at once. If you delete it from the disk, it stays in the list as **Not downloaded**.
- **Remove from list** takes only the name away. The image stays on the engine, and a repository that has it as its
  default image keeps it.
- **An image is in the list once**, [however you spell its name](#which-images-backyard-may-remove). The list can have 50
  images of your own.

The check is made only once. It doesn't promise that every job passes: a job can need other tools, such as Git, and
somebody can publish another version of the image under the same name.

The names are in `settings.json`. A version of the app that doesn't know this list yet drops it when it saves a setting.

### Update an image

The name of an image, such as `python:3`, stays the same when somebody publishes a newer version under it, for example with
security fixes. Settings says **Update available** if the registry has another version than the one on disk. **Settings →
Downloaded by Backyard** then has an **Update** button. Only images that Backyard downloaded are checked and updated, also those
that it downloaded for a job. [Your own](#which-images-backyard-may-remove) are left alone.

- **How it is found out:** the engine asks the registry for the digest that the name stands for now, a hash of the content, and
  Backyard compares it with the one on disk. Nothing is downloaded for that.
- **When the registry is asked:** while Settings shows the images, and in [the nightly update](#update-images-at-night) if you
  turned that on. The answer is kept in memory for six hours, because a registry can count each question as a download, as Docker
  Hub probably does.
- **Could not check for updates** means that nobody could tell, for example because the registry can't be reached or the image
  needs [a login that Backyard may not use](#private-images). There is no **Update** button then, and Settings asks again
  after ten minutes at the earliest. Podman before version 6.2 can't look into a registry for Backyard, so with it Settings
  always says this.
- **The update** downloads the newer version under the same name. Until it is complete, everything stays as it is, also if it
  fails or you choose **Cancel** in the list above. A job that is running goes on in the old version, and the next one gets the new.
- **The old version** has no name any more. Backyard removes it once no job and no other container uses it: after the update, after
  each job, and with **Prune unused**. If you give it a name with `docker tag` before that, it is yours and stays.

An image that is named by its digest never changes, so it is not checked. The image for browser tests has an exact version in
its name, so it isn't expected to get an update. A newer one comes with a new version of Backyard.

#### Update images at night

**Settings → Downloaded by Backyard → Update these images at night** updates all of these images by itself. It is off until you
turn it on.

- **When:** once a night, from 2 o'clock local time on. The app looks at the clock every five minutes, and starts once nothing else is
  going on, such as a job or a download. It looks again before each image. If a job has arrived meanwhile, the images that are
  left get their turn at the next quiet moment.
- **A missed night:** if the computer slept or the app was closed, the update runs at the next quiet moment, also by day. Backyard
  never wakes the computer for it and never keeps it awake. It also doesn't start a container engine: it waits until one runs.
- **Turning it on** starts nothing at once. The first update comes with the next night.
- **Private images are left out:** for updates, your login to a registry is only used while Settings shows the images, never by
  the nightly update. That one installs what a registry gives out without a login, and the rest stays as it is. Settings shows an
  update for a private image that you chose, and you install it with **Update** there.
- **If an image can't be updated,** it stays as it is until the next night, and the others still get their turn. The app's log has the
  reason. An image that takes more than two hours is given up on.

The app asks the system for the local time. On Linux it can't do that safely, because it does several things at
once, so the night starts at 2 o'clock UTC there.

### Private images

An image that `docker pull` can download with your login should work in Backyard too. Backyard uses the login that Docker has
on this machine, also if it is in the keychain, and with Podman the one of Podman or else of Docker. It never asks for a
password. [Security](security.md#logins-for-private-images) describes what it reads and where that goes.

Backyard uses the login only for images that you chose: the default image of the job's own repository, and
[the images that you added](#add-your-own-image). To use a private image in several repositories, or to name it in a
workflow, add it in Settings once. It has to be the same version, so `ghcr.io/octo/ci:2` doesn't count if you added
`ghcr.io/octo/ci:1`.

Each download is tried without a login first, and so is each [check for an update](#update-an-image). So an expired login
doesn't get in the way of public images. If the registry refuses a download, the message says what you can do. You see it when you add an image, when a download fails, and as the reason why
a job didn't start:

- **It needs a login to a registry:** run the command in the message, such as `docker login ghcr.io`, and try again. The image
  may also not exist.
- **It can't be downloaded with your login:** the login is no longer valid or may not read this image, or the image doesn't exist.
- **Backyard couldn't get the login:** the message names the file or the helper program with the problem. A helper has a minute to
  answer, for example while the system asks you to unlock the keychain. A job waits that long as well.
- **Backyard uses your login only for images that you chose:** add the image in Settings.

The app's log can also say that **the nightly update uses no login**. [Choose **Update** in Settings](#update-an-image) for that
image.

An app that you start from the desktop doesn't see a `DOCKER_CONFIG` that is only set in your terminal. It then looks in
`~/.docker`. Podman's file can also be moved, with `REGISTRY_AUTH_FILE` or `XDG_CONFIG_HOME`. Backyard doesn't look at these, so
it finds a login only in the [usual places](security.md#logins-for-private-images).

### Which images Backyard may remove

The engine is usually shared with the user's own work, so the app remembers the images it downloaded
(`images.json` in its data folder) and only ever removes those. An image becomes the app's own when its
download is complete, and the app only downloads what isn't there. So an image that you already had stays
yours, and the list says so. That is also so if you had the very same image under another name, or by its digest:
the download then only adds a name to your image, and Backyard leaves both. If the app is closed or a download is cancelled just as it ends, the image can be
there without being noted, and then counts as yours.

The app also notes the ID of the image. If you build or download another version under the same name, it is yours
from then on. An image of the app's that has disappeared is forgotten the next time Settings looks or a job needs it.

How a repository spells the name makes no difference: `python:3`, `docker.io/python:3` and `docker.io/library/python:3`
are the same image for Docker and for the app. The same name on another registry is another image.

In some cases the app can't tell that you want to keep an image. It is then on the list, and **Delete** and **Prune
unused** remove it unless a job or a container uses it:

- you download an image in a terminal while the app is downloading the same one;
- you download exactly the version that the app already downloaded, by the same name or by its digest. The engine has
  nothing to do then, and doesn't report it. To keep such an image, give it a name of your own with `docker tag`;
- you remove an image of the app's and get exactly the same version again before the app has noticed;
- you download by its digest exactly the old version that [an update](#update-an-image) replaced, while it is still on
  the engine. Backyard then removes it as soon as nothing uses it;
- the socket of the engine leads to another engine from one moment to the next, during a download or while the app
  removes images, and that one has exactly the same version of the image.

Images noted by a version of the app that didn't note the ID yet are known by their name, until this version has looked
at them once.

It remembers them per engine and only touches those of the engine in use, because you may have pulled
the same image on another one. A Docker engine is known by the ID it reports. Podman makes up a new ID
for every answer, so the app uses its socket and the folder it keeps images in. When an engine doesn't
say who it is, or before a download which images it has, the image is still used but not remembered. Images that an older version of the app
noted without an engine are no longer listed or removed; delete those yourself if you don't need them.

A version of the app that doesn't know about updates yet drops the list of replaced versions when it notes something about an
image. Such an old version can then stay on the disk without a name. `docker image prune` removes it.

### Delete images again

**Settings → Downloaded by Backyard** lists the app's own images with their sizes. The total counts layers shared
between images once per image, so the space on disk is at most that. For the same reason, deleting an image can free
less than its size. For each image, the list says:

- **Which repositories use it**, as far as the app knows: the linked ones that have it as their default image in the
  app, or get it because they have none set, and those whose jobs ran in it in the last 90 days, from the
  [job history](#job-history). The app doesn't read which images workflow files name. Such an image is used instead of the
  one chosen in the app, so a repository can need an image that isn't listed for it until a job has run in it.
- **When it was last used:** the day a job last started in it. A download doesn't count. It says **No use recorded yet** if
  no job has started in it since the app downloaded it, or since the app notes this. The date is kept with the
  image in `images.json`, and goes when the image is deleted.

**Delete** removes one image, and **Prune unused** all that nothing uses. The next job that needs a deleted image
downloads it again, so the default image can be deleted too. An image stays in these cases:

- **A job uses it**, from the moment the job knows its image, also while the image is still being downloaded or the
  container is being made. **Delete** then says which job of which repository. A job that arrives while its image is
  being removed waits for that, and downloads the image again if it is gone. The removal of another image holds up no
  job.
- **Another container uses it**, also a stopped one. **Delete** says which.
- **It also has a name that isn't Backyard's, or another image is built on it.** Backyard then only takes its own name
  away, if it can, and says that the image stays.

## Running jobs

Each job runs in its own container, created when the worker sends the job and removed when the
runner exits:

1. The image is chosen as above and pulled if it isn't on disk yet.
2. The container runs `actions/runner` (the latest release, looked up on github.com at most every
   6 hours) with the job's just-in-time config. Before that, a separate short-lived container
   from the same image downloads the release into the `backyard-ci-runners` volume, once per
   version and architecture. Only that container can write the volume; job containers mount it
   read-only, so a job can't replace the runner later jobs start. The image has to run as
   root, needs `curl`, `tar` and certificates, and can't be based on Alpine. The ten images in Settings are
   like that, and [those that you add](#add-your-own-image) are checked for it.
3. `ACTIONS_RUNNER_HOOK_JOB_STARTED` points at a check script that compares `GITHUB_RUN_ID`,
   `GITHUB_REPOSITORY` and `GITHUB_TRIGGERING_ACTOR` with the values the worker approved. On a
   mismatch it exits 1, so the job fails before any step runs. A job without those values is
   refused before its container is created.
4. Nothing from this machine is mounted: no Docker socket and no home folder, only the runner
   cache volume (read-only) and the repository's own cache volumes (see [Caches](#caches)). The
   JIT config is passed in an environment variable that is unset before the runner starts, so it
   isn't in the steps' environment. It stays in the container's configuration (and its init
   process), but it is single-use and already taken by this job's runner by the time a step
   runs.
5. When the runner exits, the container is removed and the device reports `job_finished` to the
   worker. If the runner never started (no engine, image pull failed, …) the worker re-runs the
   run on GitHub right away.

While the job runs, **Log** in its row under **Runs** shows its steps and what they print. The
app then [saves the log](live-log.md#saved-logs), so you can read and search it later. If the job failed, its
page begins with [what went wrong](live-log.md#summary-of-a-failure).

`desktop/core/src/jobs` leads a job through all of this, from the worker's message to the report, and tells the
setup guide, the history and the logs. The window's side of the app only passes on what changed. Its tests in
`desktop/core/tests/jobs.rs` need no container engine.

## Job history

**Runs** lists the jobs that came to this machine and the
[runs that went to GitHub](#runs-that-went-to-github), newest first, running jobs included: what each job was
about, how it ended, when it started and how long it took. The list can be filtered by repository and result,
and **Open** shows the job on GitHub.

The app itself records the jobs (`desktop/core/src/history`), not the window, so jobs count that run while
the window is closed. They are in `jobs.json` in the app's data folder. The image that a job ran in is noted there
too, once the job's container has started.

- **The result is GitHub's.** The runner exits with 0 even when the job failed, so the app never concludes a
  result from it. Until GitHub's word arrives, the job waits for its result, and after a minute it says
  "Unknown". That is also what stays if the worker is too old to pass results on.
- **If this machine was offline** when the job ended, the worker sends the result later
  ([kept messages](device-connection.md#kept-messages)).
- **If the app quit during a job**, the job no longer counts as running at the next start. It takes its result
  from the worker. If there is none, or the job was cancelled, the row says that Backyard was closed.
- **If a job didn't start here**, or this machine was lost while it had the job, the worker moves the run to
  GitHub. The row of the job says so and why. The new attempt on GitHub gets no row of its own, but
  **GitHub logs** in this row shows [its jobs and their logs](live-log.md#logs-of-runs-on-github).
- **A re-run** gets rows of its own, with the number of the attempt.

Jobs leave the list 90 days after they arrived, and the oldest ones earlier if there are more than 1000. If
the file can't be read, the app starts a new list, says so on the page, and keeps the old file as
`jobs.unreadable.json`. The [saved logs](live-log.md#saved-logs) of the jobs in it are deleted, since no row leads to them
any more. The page says that too.

### Runs that went to GitHub

A run that asked Backyard and went to GitHub is in the same list, with the reason and what helps. The filter
**Went to GitHub** shows these runs and the jobs that were moved there. The list doesn't say how such a run ended.
**GitHub logs** asks for its jobs on GitHub, their results and [their logs](live-log.md#logs-of-runs-on-github), and **Open**
shows it on GitHub.

- **If this machine was off**, the runs appear once the app is back. The worker keeps the reasons for up to 7
  days ([kept messages](device-connection.md#kept-messages)).
- **Of someone else's run**, or one from a fork, the list has only the number, the repository and the reason.
- **A workflow without `id-token: write`** can't ask Backyard, so its runs can't be in the list. The page names the
  workflows that the last [check](workflow-check.md) found on the default branch, with the lines they lack. It
  doesn't say that one of them ran, because the app can't know that.
- **Some reasons never get here**, because the worker can't tell whose run it is
  ([pick](pick.md#runs-that-cant-be-explained-this-way)).

These runs stay for 90 days too, at most 500 of them. They have their own limit, so other people's runs can't
push a job out of the list. If there are more, other people's runs leave first, so they can't push out yours
either.

## Notifications

The app tells you when a job of this machine has failed, also while the window is closed. **Settings →
Notifications** sets it for each linked repository:

| Choice                      | What sends a notification                                                                         |
| --------------------------- | ------------------------------------------------------------------------------------------------- |
| **Failures only** (default) | A job that **Runs** shows as failed or timed out                                                  |
| **Always**                  | Every job that ends: passed, failed, cancelled, or one that didn't start here and moved to GitHub |
| **Never**                   | Nothing                                                                                           |

- **One per result.** It comes when the [job history](#job-history) first learns how a job ended, so a result
  that arrives twice, or again after a restart, doesn't repeat it.
- **Results older than an hour send none.** After days offline many can arrive at once. They are all under
  **Runs**.
- **[Runs that went to GitHub](#runs-that-went-to-github) send none**, because none of their jobs came here.
- **A job that the worker moved to GitHub** hasn't failed. With **Always**, its notification says that it moved, or
  only that it was cancelled if the reason arrives after that.
- **A job without a known result sends none**, for example with a worker too old to pass results on.
- **The text** is the job's name, how it ended, and the repository. Nothing from the log.

A click opens the window on **Runs**, with that job marked. How far that works depends on the system:

| System  | A click opens the job                                                                                                      |
| ------- | -------------------------------------------------------------------------------------------------------------------------- |
| macOS   | Always, also later from Notification Center, and after Backyard was quit                                                   |
| Windows | While the notification is on the screen. Once it has moved to the notification center, a click there doesn't reach the app |
| Linux   | While Backyard runs and the desktop still shows the notification, if the desktop reports clicks at all                     |

macOS asks for permission when the first notification comes, not at the first start. If you said no, Settings
says so and opens the page of the system settings where you can change it. Windows and Linux don't ask, and
don't tell the app when you have switched its notifications off.

The decision and the words are in `desktop/core/src/notifications.rs`; `desktop/src-tauri/src/notifications`
shows them, on macOS through Apple's UserNotifications framework and elsewhere through Tauri's notification
plugin. On macOS that needs the bundled app: under `tauri dev` there are no notifications. On Windows they
only show properly in the installed app.

## Caches

Jobs keep what they download in volumes, so the next job of the same repository starts faster.
Each repository has its own volumes (`backyard-ci-cache-<owner>--<name>-<kind>`), so a job can
only ever change the caches of its own repository, never what a job of another repository runs.
The volumes carry labels naming their repository and kind, and a job only mounts a volume
labelled for its own repository: two repositories whose names give the same volume name, or a
volume someone else created with that name, make the job fail to start instead.

Within a repository the caches are shared by all of its runs, whatever the branch (unlike
`actions/cache`, which keeps a pull request branch from changing the default branch's cache).
Only runs the linked owner triggers reach the device, so that is one trust boundary, but a
run's code can change what later runs of the same repository find in these folders, downloaded
actions included. Clear the caches if a run executed code you don't trust.

| Volume      | Mounted at               | What is in it                                                        |
| ----------- | ------------------------ | -------------------------------------------------------------------- |
| `tools`     | `/opt/hostedtoolcache`   | Versions `actions/setup-node`, `setup-python`, `setup-go`… installed |
| `packages`  | `/opt/backyard-ci/cache` | npm, pnpm, Yarn, pip, Go, Cargo and Gradle downloads                 |
| `workspace` | `/opt/backyard-ci/work`  | The runner's `_work` folder: earlier checkouts and actions           |

- The tool cache starts with what the image ships in `/opt/hostedtoolcache` (the engine copies
  it into the volume the first time). `RUNNER_TOOL_CACHE` and `AGENT_TOOLSDIRECTORY` point at it.
- Package managers find their cache through `npm_config_cache`, `npm_config_store_dir` (pnpm),
  `YARN_CACHE_FOLDER`, `PIP_CACHE_DIR`, `GOMODCACHE`, `GOCACHE` and `GRADLE_USER_HOME`. Cargo has
  no setting for its downloads alone, so the job's `registry` and `git` folders in `CARGO_HOME`
  are links into the volume.
- The runner's `_work` folder is a link to the `workspace` volume, so `actions/checkout` finds
  the repository from the last job and only fetches what changed (it cleans the folder first,
  as on any self-hosted runner). A checkout can only be used by one job at a time: when two jobs
  of a repository run at once, the second gets an empty work folder and checks out in full.

Settings › Cache shows how much space the tool cache and the Git and package caches take over
all repositories, and clears either. A cache that a job uses stays, from the moment the job is
made ready until its container is gone. A job that arrives while just its own cache is being
removed waits for that, and starts with an empty one. If the engine can't tell the size of a cache,
its group shows "Size unknown".

## Disk space limit

**Settings › Disk space** sets a maximum for the images that Backyard downloaded and for the caches of the
engine in use: 20, 50, 100, 200 or 500 GB. There is no limit until you set one. Before a maximum is saved,
the window shows what would go now, in order, and asks. From then on Backyard removes by itself. If
something else would go by the time you answer, nothing is saved, and it asks again with the new list. Once you
have confirmed, you can only choose again when the maximum is set. That can take a while on a slow engine, and it goes
on if you leave Settings.

**What it may remove** is what **Prune unused** may, under
[the same rule about whose image it is](#which-images-backyard-may-remove), and also the caches of each
repository and the volume `backyard-ci-runners` with the downloaded versions of the runner.

**What counts:** each image in full, although images can share parts. So what is counted takes up no more
than the total. Your own images don't count. A cache whose size the engine doesn't tell isn't counted either
and stays, and the window says how many there are. It is about the space in the container engine. Whether
macOS gets it back depends on the engine, and Backyard promises nothing about that.

**What goes first:** old versions that [an update](#update-an-image) replaced, then what was unused the longest.
For an image and for a cache, the last job start with it counts. If no job has used it, it counts from when the app
first noticed it, for a new image usually right after its download. An update isn't a new download here, so the image
keeps its date and can go right after it was updated. The window shows what goes next. That can also be what the last
job used, if it is still too much without what was unused for longer. The next job that needs it then downloads it
again.

**When it happens:** after a job, after a download, an update or the check of an image, and once you have confirmed
a maximum. If you choose another engine, the maximum holds there too, without another question. In the first
15 minutes after its start, Backyard removes nothing for the limit, because it no longer knows which runs it
approved before.

**What stays:**

- Everything that a job uses, from the moment the job is made ready until its container is gone.
- The image and the caches of a run that this machine has just approved, until its job has them, for at most
  15 minutes. Backyard can't know of a run before it is asked about it, or of later jobs of a run. Such a job
  downloads again what is gone.
- An image or a cache that another container uses.
- An image that is being downloaded, updated or checked, or that the engine keeps because it has another name
  or another image is built on it.

If too much has to stay, the window names it and says why. The limit never refuses or puts off a job. One can
only wait while just its own image or cache is being removed. It then downloads the image again, or starts with
an empty cache.

**Before a download** with **Download** or **Update** in Settings, the window asks if the image may not fit below the
maximum. How much an image takes up unpacked is only known afterwards, so Backyard counts four times
[the size of its download](#images-to-choose-from) as an estimate. You can go on anyway. The image itself can then be
among what goes: a new one if everything else has to stay, for example, and an updated one because it keeps its
date. If you set another maximum while the window asks, the question goes, because it is about the one before. The
window doesn't ask about an image whose download size it doesn't know, or if the engine doesn't say in
time how much is used.

## The app's log

The app writes down what it does in `backyard.log` in its data folder: `~/Library/Application
Support/dev.backyard-ci.desktop` on a Mac, `%APPDATA%\dev.backyard-ci.desktop` on Windows and
`~/.local/share/dev.backyard-ci.desktop` on Linux. It is about Backyard itself, not about your jobs,
whose output isn't in it:

- each start and end of the app, with its version and the system, and crashes;
- the container engine it uses, and why one doesn't answer;
- when it went online, and why a connection ended;
- each run that was approved or sent to GitHub, and each job, with the IDs that GitHub uses;
- why a notification couldn't be shown;
- downloads of images and updates that failed, and every error that the window showed.

When the file reaches 512 KB, it becomes `backyard.old.log` and replaces the one before. So the log never
takes more than 1 MB, and what happened before the last restart is still there. Times are in UTC. An error
that comes again and again, such as while no engine runs, is written at most every ten minutes. If the
file can't be written, the app goes on without it and later notes how many messages are missing.

Secrets and your home folder are taken out before a message is written
([what that covers](security.md#the-apps-log-and-problem-reports)).

In the code, `app_log::info`, `warn` and `error` (`desktop/core/src/app_log.rs`) write a message from
anywhere, and `app_log::changed` is for something that is checked again and again. The messages about
jobs, the connection and the engine are together in `log_events.rs`. Write a repository as `repository
owner/name`, because that is how a report finds the names to hide.

## Problem report

**Settings › Problem report › Report a problem** puts a text file together that you can attach to a bug
report. It has four parts: the versions, the container engine, your settings and the app's log. The app shows
all of them first:

- Untick a part to leave it out.
- **Hide repository names** is on to begin with. Each repository then has a number, the same one in every
  part, wherever its name or its owner's stands. Everyday words such as `app` or `docker` stay, as they
  give nothing away.
- **Save report** asks where to save the file. It has exactly the text you saw. The app sends it nowhere.

## Development settings

| Variable                             | Default                                                                                           |
| ------------------------------------ | ------------------------------------------------------------------------------------------------- |
| `BACKYARD_CI_WORKER_URL`             | `https://backyard-ci.philipswiezak.workers.dev`                                                   |
| `BACKYARD_CI_APP_SLUG`               | `backyard-ci` (github.com/apps/<slug>)                                                            |
| `BACKYARD_CI_PULL_REQUEST_CLIENT_ID` | Empty, so the app offers no pull requests ([GitHub App](github-app.md#the-app-for-pull-requests)) |
| `BACKYARD_CI_PULL_REQUEST_APP_SLUG`  | `backyard-ci-pull-requests`                                                                       |

`bun run --cwd desktop tauri dev` runs the app against them. On Linux and Windows
the `backyard-ci://` scheme is registered when the app starts, and by the installers; on macOS it is registered by the
bundled app (`bun run build:desktop`). [Releasing the app](releasing-app.md) covers the downloads.

## App icons

`desktop/src-tauri/icons/icon.svg` is the source of the app's icons; the other files in that
folder are generated from it. After changing it, render it at 1024 × 1024 with Chromium or Chrome
and let Tauri make the rest. From `desktop/src-tauri/icons`:

```sh
chromium --headless --window-size=1024,1024 --default-background-color=00000000 \
  --screenshot=/tmp/icon.png icon.svg
bun run tauri icon /tmp/icon.png --output /tmp/icons
cp /tmp/icons/{32x32.png,128x128.png,128x128@2x.png,icon.png,icon.icns,icon.ico} .
```

Tauri also makes mobile and Windows Store icons, which the app doesn't use.
