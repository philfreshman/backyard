# End-to-end test

Two parts prove the whole path:

1. **Automated**, in CI: [`worker/test/e2e.test.ts`](../worker/test/e2e.test.ts) runs the real
   worker (routes, Durable Objects, GitHub client) against a fake GitHub API and a fake device,
   for every scenario below. The desktop side is covered by `desktop/core` tests, which run
   against a real container engine where one is available.
2. **Manual**, against real GitHub with a sample repository and the desktop app on your Mac.
   Only this part proves that GitHub, the deployed worker, the `actions/runner` download and your
   container engine work together. The steps are below.

| Scenario                                  | Expected                                                           | Automated test                                                              |
| ----------------------------------------- | ------------------------------------------------------------------ | --------------------------------------------------------------------------- |
| A. Owner push, device online              | Job runs on the device                                             | runs the owner's push on the owner's device                                 |
| B. Device offline                         | `ubuntu-latest` (`device_offline`)                                 | sends runs to ubuntu-latest while the device is offline, and tells it later |
| C. Someone else starts or re-runs the run | `ubuntu-latest` (`actor_not_owner` / `triggering_actor_not_owner`) | sends runs to ubuntu-latest when someone else started or re-ran them        |
| D. Pull request from a fork               | `ubuntu-latest` (`no_oidc_token` / `fork_pull_request`)            | sends pull requests from forks to ubuntu-latest                             |
| E. Workflow forces a `backyard-` label    | Run cancelled, never runs anywhere                                 | cancels a run whose workflow forces a backyard label without pick           |
| F. Device goes offline mid-job            | Run cancelled and re-run; the re-run goes to `ubuntu-latest`       | re-runs a run on GitHub when the device goes offline mid-job                |
| G. "Re-run failed jobs" by someone else   | The job fails on the device before its first step                  | `desktop/core` executor hook tests                                          |

## Before you start

- [ ] The worker is deployed from the code you want to test: the newest `development`, or `main` before you
      tag a release (`npx wrangler deploy` in `worker/`).
      Changes since your last deploy need it: `/links/repositories` (#10), `jobId` and
      `triggeringActor` in job messages, `job_finished` (#13), the names and kept results of jobs (#55), and
      `/links/run-jobs` and `/links/job-log` (#61).
- [ ] The GitHub App exists with the permissions in [GitHub App](github-app.md), and its
      secrets are set.
- [ ] The desktop app is built from the same commit (`bun run build:desktop`) and running.
- [ ] A container engine is running (Docker Desktop or OrbStack; see check H).

## Set up the sample repository

1. Create a repository, for example `backyard-test`. Make it public if you want to test fork pull
   requests with a second account (D). Otherwise private is fine.
2. Copy the contents of [`e2e/sample-repo/`](../e2e/sample-repo) to its root, including
   `.github/`, and push. The first push already runs `CI`. Ignore that run until the repository
   is linked.
3. In the desktop app, choose **Link repository**, install the App on `backyard-test`, and
   confirm. The repository appears on the dashboard.

To see where a job ran, open the run on GitHub. The `pick` job's log says
`Jobs run on backyard-<run_id> (your device).` or `Jobs run on ubuntu-latest (<reason>).` On the device, a job
shows up as a container named `backyard-ci-<run_id>-<job_id>` while it runs:

```sh
docker ps -a --filter label=dev.backyard-ci.run-id
```

## Scenarios

### A. Owner push runs on the device

1. Push any commit to `backyard-test`.
2. Expected:
   - [ ] `pick` answers `backyard-<run_id>`.
   - [ ] The `test` job is picked up within seconds. The "Where this job runs" step names a runner
         `backyard-<run_id>-<job_id>`.
   - [ ] All steps pass, and the run is green.
   - [ ] Afterwards `docker ps -a --filter label=dev.backyard-ci.run-id` shows nothing (the
         container was removed).
   - [ ] **Runs** in the app shows the job as **Running** and then as **Passed**, with its workflow,
         branch and commit. **Open** leads to the job on GitHub.

### B. Device offline goes to ubuntu-latest

1. Quit the app (tray › **Quit Backyard**), then push a commit.
2. Expected:
   - [ ] `pick` says `ubuntu-latest (device_offline)`, and `test` runs on a GitHub-hosted runner.
3. Start the app again. Expected:
   - [ ] **Runs** shows the run as **Went to GitHub**, with `ci.yml`, the time of the push and "This machine
         was offline."
   - [ ] After another restart of the app it is still there, once.

### C. Another person's run goes to ubuntu-latest

Needs a second GitHub account with write access to `backyard-test`.

1. From the second account, push a commit (or run `CI` with **Run workflow**).
2. Expected:
   - [ ] `pick` says `ubuntu-latest (actor_not_owner)`.
3. From the second account, re-run a run that you started (**Re-run all jobs**).
4. Expected:
   - [ ] `pick` says `ubuntu-latest (triggering_actor_not_owner)`.
   - [ ] **Runs** shows both as **Went to GitHub**, with their numbers but no name of the workflow or the other
         person.

### D. Fork pull request goes to ubuntu-latest

Needs a second account and a public `backyard-test`.

1. From the second account, fork `backyard-test`, change a file and open a pull request.
2. If GitHub asks, approve the workflow run.
3. Expected:
   - [ ] `pick` says `ubuntu-latest (no_oidc_token)`. Fork runs get no OIDC token.
   - [ ] Nothing appears in `docker ps -a --filter label=dev.backyard-ci.run-id`.

### E. A forced backyard label is cancelled

1. Actions › **Forced label** › **Run workflow**.
2. Expected:
   - [ ] Within a few seconds the run is **cancelled**, and the `sneaky` job never started. Its
         log has no "This must never run".
   - [ ] No container was created on the device.

### F. Going offline mid-job re-runs the run on GitHub

1. Actions › **CI** › **Run workflow**, with `busy-seconds` = `600`.
2. Once the "Stay busy" step is running on the device, turn off Wi-Fi. (Quitting the app works
   too, but then nothing removes the job's container afterwards: `docker rm -f` it by hand.)
3. Wait a bit over 2 minutes (the offline grace period).
4. Expected:
   - [ ] The run is cancelled, then re-run on GitHub (attempt #2).
   - [ ] In attempt #2, `pick` says `ubuntu-latest (triggering_actor_not_owner)`, because the
         App started the re-run. `test` runs on GitHub and finishes after 10 minutes.
5. Turn Wi-Fi back on. Expected:
   - [ ] **Runs** shows the job of attempt #1 as **Moved to GitHub**, because this machine lost its connection.
         Attempt #2 has no row of its own.
   - [ ] The app is online again. Once its runner hears of the cancellation, the container
         from attempt #1 exits and is removed (`docker ps -a --filter label=dev.backyard-ci.run-id`).

### G. "Re-run failed jobs" by someone else fails on the device

Needs the second account. `Re-run failed jobs` doesn't run `pick` again, so the worker hands the
job to your device on the strength of the first approval, and the device's own check refuses it.

1. Make `CI` fail on the device: push a commit that breaks `test/sum.test.js`. **Runs** in the app shows
   the job as **Failed**.
2. From the second account: open that run › **Re-run failed jobs**.
3. Expected:
   - [ ] The re-run `test` job fails in its "Set up runner" step (where the job-started hook runs) with
         `backyard-ci: run was triggered by <second account>, not <you>`. No step of the workflow
         ran.
4. Revert the breaking commit.

## H. Container engines on the Mac (#11)

Do this once with **Docker Desktop** and once with **OrbStack**:

1. Start only that engine. Open the app's **Settings**.
2. Expected:
   - [ ] **Automatic** finds the engine. "In use" shows its socket
         (`~/.docker/run/docker.sock` for Docker Desktop, `~/.orbstack/run/docker.sock` for
         OrbStack). Health shows "Connected · <product> <version>".
3. With both running, choose each engine explicitly.
   - [ ] "In use" and Health follow your choice. The choice survives a restart of the app.
4. Stop the chosen engine and choose **Check again**.
   - [ ] Health shows "Not reachable" with a reason. The app keeps running.
5. With each engine, run scenario A once.
   - [ ] The job passes. Settings › Images shows `ghcr.io/catthehacker/ubuntu:act-24.04`
         as ready to use, and Settings › Cache shows sizes. If it shows "Size unknown", note the
         engine and its version.

## I. Cache speed-up (#14)

1. Settings › Cache: **Clear** both groups, so the first run starts cold.
2. Actions › **Benchmark** › **Run workflow**. Wait until both `build` jobs finish.
3. Run **Benchmark** again.
4. Note each `build` job's duration (the run's summary page), and the duration of the
   `actions/checkout`, `setup-node`, `setup-python` and `npm install` steps, in the table below.
   Paste it into issue #14.

| Run | Runner        | Job | checkout | setup-node | setup-python | npm install |
| --- | ------------- | --- | -------- | ---------- | ------------ | ----------- |
| 1   | device (cold) |     |          |            |              |             |
| 1   | ubuntu-latest |     |          |            |              |             |
| 2   | device (warm) |     |          |            |              |             |
| 2   | ubuntu-latest |     |          |            |              |             |

Expected: on the warm run, `setup-node` and `setup-python` report a cache hit ("Found in cache")
and `npm install` is faster than on the cold run. The first job on a new image also pays for the
image pull (about 1.3 GB for `act-24.04`). Pull it before you measure by running scenario A once.

## J. Live log (#57)

The tests use the runner's worker without GitHub, so check once that a real job looks the same:

1. Run scenario A with a workflow that has a step which prints a line every second for half a minute, a step that
   prints a secret of the repository, and a step that fails.
2. Open **Runs** and choose **Log** while the first step runs.
   - [ ] The steps have the names, order and states that GitHub shows, and lines appear within a few seconds.
   - [ ] The secret shows as `***`.
   - [ ] Scrolling up stops the log from moving, and **Follow the log** goes on.
   - [ ] When the job is over, the page shows the step that failed, up to its last line.

## K. Notifications (#60)

Needs the bundled app (`bun run build:desktop`), which macOS has never asked about notifications. Close the window
before each run.

1. Push a commit that breaks `test/sum.test.js`.
   - [ ] When the job has failed, macOS asks whether Backyard may show notifications. It didn't ask before.
   - [ ] After **Allow**, one notification says "test failed" with the repository.
2. Click it.
   - [ ] The window opens on **Runs**, with that job marked.
   - [ ] It does so too while the window shows the **Log** of a job.
3. Break the test again, quit Backyard when the notification has come, and click it in Notification Center.
   - [ ] Backyard starts and opens **Runs** with that job marked.
   - [ ] No notification comes a second time.
4. Settings › Notifications: choose **Never** for `backyard-test`, and push another failing commit.
   - [ ] **Runs** shows the job as **Failed**, and there is no notification.
5. Choose **Always**, and revert the breaking commit.
   - [ ] One notification says "test passed", also with Backyard's window in front.
6. In the system settings, switch off notifications for Backyard, and go back to Settings › Notifications.
   - [ ] It says that macOS doesn't let Backyard show notifications. **Open notification settings** leads to
         Backyard's page there. After you allow them again and come back, the note is gone.
7. On Windows and Linux, with the installed app: repeat 1, 2 and 4.
   - [ ] There is one notification and no question. A click opens the job while the notification is on the screen.

## L. Saved logs (#58)

Needs the jobs of scenario J, and one job that ended more than 24 hours before.

1. Close the window, run scenario J again, and quit Backyard when the job is over. Switch off the network and start
   Backyard.
   - [ ] **Runs** has a **Log** button for this job and for the old one, and both logs open.
   - [ ] The search finds a line that a step printed near its start, and **First error** goes to the failed step.
   - [ ] **Copy this step** and **Export all steps** give plain text. The file is where you saved it.
2. Switch the network on again and run the job once more. Quit Backyard while the job prints lines, and start it again.
   - [ ] The log of this job opens and says that it is not complete.
3. Settings › Saved logs: choose **1 day**.
   - [ ] The number of saved logs goes down. The row of the old job has no **Log** button any more.
4. Start a job, and choose **Delete all saved logs** while it runs.
   - [ ] Backyard asks first. Then there are no saved logs, and the log of the running job goes on.

## M. Failure summary (#59)

Needs the failed job of scenario J, with a step that prints a secret of the repository right before it fails.

1. Open **Runs** and choose **Log** of this job.
   - [ ] The page begins with the step that GitHub shows as failed, and with its last lines. The secret shows as `***`.
2. Choose **Copy for an AI assistant** and paste into a text editor.
   - [ ] It is the same text as in the window. It has the repository, the job, the step and the lines, and no secret.
3. Run a workflow in which one step fails with `continue-on-error: true` and the job passes, and open its log.
   - [ ] Once **Runs** shows the job as passed, its page has no summary of a failure.
4. Start a job that runs for a minute, cancel it on GitHub, and open its log.
   - [ ] Once **Runs** shows the job as cancelled, its page has no summary of a failure.

## N. Logs of runs that went to GitHub (#61)

Needs a run of scenario B, one of scenario F, and the deployed worker with `/links/run-jobs` and `/links/job-log`. One job
of these should have failed, with a step that prints a secret of the repository.

1. Before you deploy the worker: open **Runs** and choose **GitHub logs** of the run of scenario B.
   - [ ] The page says that the worker is too old. After you deployed it, **Refresh** lists the jobs.
2. Compare the list with the run on GitHub, and choose **Log** of the failed job.
   - [ ] The jobs and their results are the same. The log opens with its steps, and the lines are in the same steps as on
         GitHub. The page begins with what went wrong. The secret shows as `***`.
   - [ ] The search, **First error**, **Copy this step** and **Export all steps** work.
3. Choose **GitHub logs** of the job of scenario F.
   - [ ] It lists the jobs of the second attempt, the one on GitHub.
4. Start a run that goes to GitHub and takes a minute, and choose **GitHub logs** while it runs.
   - [ ] The running job has no **Log** button. Once it is over, **Refresh** brings it.
5. On GitHub, delete the logs of one of these runs (**⋯** › **Delete all logs**), and choose **Log** of one of its jobs.
   - [ ] The page says that GitHub has no log of this job.
6. Save a [problem report](desktop.md#problem-report) and look into `backyard.log`, and into the worker's log on Cloudflare.
   - [ ] None of them has an address with `blob.core.windows.net` or a line of a log.
7. Quit Backyard, and look into the folder `logs` of its data folder.
   - [ ] It has no file for a job that ran on GitHub.

## O. Images to choose from (#63)

Needs an engine without most of the ten images. Don't remove images of your own for this. Look at the engine with
`docker images`.

1. Open **Settings** and look at **Images**.
   - [ ] It lists ten images. Those that you already had say that they are yours. The others say **Not downloaded**, with
         a size.
2. Choose **Download** for one that isn't there, and **Cancel** halfway.
   - [ ] It says **Not downloaded** again, and `docker images` doesn't list it.
3. Choose **Download** for it again, and quit Backyard halfway. Start it again.
   - [ ] It says **Not downloaded**. After another **Download** it is ready to use, and also listed under **Downloaded by
         Backyard**.
4. Start another download, and stop the engine halfway.
   - [ ] The image says why the download failed. After you started the engine again and chose **Check again**, you can
         start it again.
5. Choose **Prune unused** under **Downloaded by Backyard**.
   - [ ] The image from step 3 is gone. Every image that you had before is still there.
6. Before a release: for each of the ten images, set it as `image` in `pick`, push, and let the run come to this machine.
   Let the job check out the repository and use the language's tools. Do it on a Mac with Apple silicon and on a
   machine with an Intel or AMD processor.
   - [ ] Each job passes. The [workflow for this](releasing-app.md#make-a-release) does the same with a made-up job, so
         only this shows that GitHub's own job runs, and that `actions/checkout` works: one image has no Git.

## P. Start, tray and quitting

Needs the bundled app (`bun run build:desktop`) and a linked repository. No automated test covers the start of the app.

1. Start Backyard.
   - [ ] The window opens, and the menu of the tray icon says **Online** after a moment.
2. Switch off the network, wait up to two minutes, and switch it on again.
   - [ ] The dashboard and the menu of the tray icon say **Offline**, and **Online** again a minute or so after the
         network is back.
3. Close the window, and push a commit.
   - [ ] The tray icon stays, and the job runs on the device. **Open dashboard** in the tray menu brings the window back.
4. Close the window, and run `open backyard-ci://linked` in a terminal.
   - [ ] The window comes back.
5. Quit Backyard with **Quit Backyard** in the tray menu, and run the same command again.
   - [ ] The tray icon is gone after quitting, and `backyard.log` in the data folder ends with "Backyard ends".
   - [ ] The command starts Backyard, and the window opens.

## Q. Settings that stay

Needs a linked repository. No automated test covers the way from the window to `settings.json` in the data folder. The
installed Backyard uses the same folder, so note your own settings before you change them.

1. If **Install updates automatically** is there, switch it to the other choice, and choose **Check now** once that is
   offered. The checkbox is only there in a build in which [updates are on](releasing-app.md#turn-on-automatic-updates-once).
   Without it, skip this step.
   - [ ] The checkbox stays as you set it.
2. Change the engine, when `backyard-test` sends notifications, and on the dashboard the default image of
   `backyard-test`, to `node:22`. Let saved logs stay for **more** days than before. With fewer, Backyard deletes the
   older logs right away, also those of the installed app. If it is 90 days already, leave it.
3. Quit Backyard and start it again.
   - [ ] Everything that you changed is as you left it, also the checkbox of step 1.
4. Enter `node 22` as the default image.
   - [ ] The dashboard says `"node 22" is not an image reference`. After a restart the image is still `node:22`.
5. Set everything back to what you noted. For the saved logs, choose exactly the number of days from before: that
   deletes only logs that would have been too old without this test as well.

## R. The window follows a job

Needs a linked repository and a workflow with one job that runs for a minute. No automated test covers that the window
hears of a change.

1. Open **Runs**, push a commit, and leave the page open.
   - [ ] The job appears by itself, and **Log** shows its steps while it runs.
   - [ ] Once it is over, the row shows GitHub's result by itself, and **Log** still opens its log.
2. Do the same with the [setup guide](setup-guide.md#first-run) open at **First run**.
   - [ ] It says by itself that the job runs, and then how it ended.
3. Open **Settings** at **Cache** while no job runs, and **Clear** both groups. This deletes the caches of all
   repositories. Push again, and leave the page open.
   - [ ] Both say **Empty** at first. Once the job is over, each shows a size by itself.
4. Set **Notifications** of the repository to **Always**, close the window, and push again.
   - [ ] One notification says how the job ended.
5. Stop the container engine and push again.
   - [ ] The row says that the job didn't start and why, and the run continues on GitHub.

## S. Delete one image (#64)

Needs a linked repository whose workflow has one job that runs for a few minutes, and two images under **Settings ›
Downloaded by Backyard**: the one that the job runs in, and another one that nothing uses. **Download** in **Images**
gets you both. Don't use images of your own for this. No automated test covers a real job together with a real engine.

1. Push, and open **Settings** once the job runs.
   - [ ] The image of the job says **Last used** with today's date, and names the repository.
   - [ ] The other image says **No use recorded yet**, unless a job ran in it before.
2. Choose **Delete** for the image of the job while the job runs.
   - [ ] The card says which job of which repository is using the image. The job goes on and passes.
3. Choose **Delete** for the other image.
   - [ ] It is gone from the list and from `docker images`. **Images** says **Not downloaded** for it. All other images
         are still there.
4. Once the job is over, choose **Delete** for its image, and push again.
   - [ ] The image goes. The new job downloads it again and passes.
5. Push again, and choose **Delete** for the image right away, before the job has started.
   - [ ] Either the card names the job, or the job downloads the image again. The job never fails because its image is
         missing.
6. Name the other image in the workflow file as `image` in `pick`, push, and wait for the job to start. Then leave
   **Settings** and open it again.
   - [ ] That image says that jobs of the repository ran in it in the last 90 days.
7. If you use Podman, do steps 1 to 4 with it as well.

## T. Add your own image (#65)

Needs a linked repository and an engine without `fedora:latest`. Don't remove images of your own for this: use another
image that has `curl` and `tar`, such as `buildpack-deps:curl`, if you have it. No automated test covers the way from
the window to a real engine.

1. Leave the dashboard open once, so that it is loaded. In **Settings › Images**, enter `fedora:latest` and choose **Check
   and add**.
   - [ ] The card shows the download, and then that it is checking.
   - [ ] Meanwhile `docker inspect backyard-ci-image-check` shows `"Mounts": []`, and under `Env` nothing from Backyard.
   - [ ] The image joins the list as **Ready to use**. `docker ps -a` has no `backyard-ci-image-check` any more.
   - [ ] The dashboard suggests it for a repository, without a restart.
2. Set it as the default image of the repository, and push.
   - [ ] The job runs in it. The "Where this job runs" step passes. A later step can fail if the image lacks a tool.
3. Enter `docker.io/library/fedora`.
   - [ ] The card says that `fedora:latest` is already in the list.
4. Enter `ubuntu:24.04`, `backyard-no-such-image`, and the name of a private image that isn't on the engine, one after the
   other.
   - [ ] The first is refused because `curl` is missing. For the others, the card says that the image doesn't exist, or
         needs a login, and shows the command for its registry. None joins the list. If you are logged in to that
         registry, it says that the image can't be downloaded with your login. Your own private image then passes:
         see [V](#v-private-images-68).
5. Enter another image and choose **Cancel** during the download. Do it again and cancel during the check.
   - [ ] Each time the card says that it was cancelled, the image isn't in the list, and no `backyard-ci-image-check` is
         left.
6. Stop the engine and enter an image. Start it again, switch off the network, and enter one that is on the disk.
   - [ ] The card says that it could not check the image, and why, and doesn't say that jobs can't start in it.
7. **Delete** `fedora:latest` under **Downloaded by Backyard**.
   - [ ] It stays in the list as **Not downloaded**. **Download** gets it again.
8. Quit Backyard and start it again. Then choose **Remove from list**.
   - [ ] The image was still in the list after the start. Afterwards it is gone from there and from the suggestions of the
         dashboard, and still in `docker images`.
9. If you use Podman, do steps 1, 4 and 5 with it as well, and add `hello-world`.
   - [ ] `hello-world` is refused because it has no shell. Podman words its errors itself, so only this shows that Backyard
         understands them.

## U. The image that fits a repository (#66)

Needs the worker with this feature deployed, and two linked repositories of yours without a default image: one with a
`go.mod` in its main folder and a workflow whose `pick` names no image, and one with a `requirements.txt` and such a
workflow that uses `actions/setup-python` as well. No automated test covers what real GitHub lists together with the way from the window to
`settings.json`. The installed Backyard uses the same folder.

1. Open the dashboard and wait for the checks.
   - [ ] The Go repository offers `golang:1`. Its image field is empty. The Python repository offers nothing.
2. Push without a click on the offer.
   - [ ] The job runs in the usual image: `docker ps` shows it next to the job's container.
3. Choose **Use**, and push again.
   - [ ] The offer is gone, and the field says `golang:1`. `docker ps` shows that the job runs in that
         image. A step can fail if the image lacks a tool.
4. Clear the field and choose **Save**.
   - [ ] The offer is back.
5. Choose **Dismiss**. Then choose **Check again**, and quit Backyard and start it again.
   - [ ] The offer stays away each time, and the field stays empty.
6. Take `actions/setup-python` out of the workflow of the Python repository, commit, and choose **Check again**.
   - [ ] It offers `python:3`.
7. Add `with: { image: "node:22" }` to its `pick` step, commit, and choose **Check again**.
   - [ ] The offer is gone.

## V. Private images (#68)

Needs a private image with `curl` and `tar` in a registry of yours, such as a private package on `ghcr.io`, a token for it that
you can revoke, and two linked repositories. The automated tests use made-up registries, logins and helpers, so only this shows
that real ones work. Do it with Docker, and again with Podman if you use it. Then use `podman` instead of `docker`, and log
out in both at step 1, because with Podman the logins of Docker count too.

1. Run `docker logout ghcr.io`, and `docker rmi` for the image. In **Settings › Images**, enter its name and choose **Check and add**.
   - [ ] The card says that the image doesn't exist, or needs a login to `ghcr.io`, and to run `docker login ghcr.io`.
2. Run that command with the token, and choose **Check and add** again.
   - [ ] The system may ask whether the helper may read the keychain. The image joins the list.
3. Set the image as the default image of the first repository, delete it from the engine, and push.
   - [ ] The job downloads the image and runs in it.
4. Choose **Remove from list**, and delete the image from the engine. Name it as `image` in the `pick` step of the second
   repository, and push.
   - [ ] The job doesn't start. The reason in the job history says to add the image in Settings.
5. Add the image again, and delete it from the engine. Choose **Download** for it, delete it again, and run the job from step 4
   once more.
   - [ ] Both downloads work, and the job runs in the image.
6. Revoke the token, but stay logged in. Delete the image and choose **Download** for it. Then download a public image from the
   same registry that isn't on the engine, such as `ghcr.io/catthehacker/ubuntu:act-24.04`.
   - [ ] The private image says that it can't be downloaded with your login to `ghcr.io`. The public one is downloaded.
7. Look for the token, and for `echo -n 'user:token' | base64` with your own values, in Backyard's data folder and in a problem
   report.
   - [ ] Neither is there.

## W. Image updates (#67)

The automated tests update a real image while a container runs in it, on the engine of CI and without a login. Only this shows
that it works with Docker's older image store, with your login, and on your Mac. To get an outdated image, give an older one
the name of a newer one while Backyard believes that it downloaded it:

1. In **Settings › Images**, delete `python:3` if it is there, and choose **Download** for it. Quit Backyard. Then run:

   ```sh
   docker pull python:3.12
   docker rmi python:3
   docker tag python:3.12 python:3
   docker rmi python:3.12
   docker inspect --format '{{.Id}}' python:3
   ```

   In `images.json` in Backyard's data folder, replace the ID that is noted for `python:3` with the one that the last command
   printed. Start Backyard and open Settings.
   - [ ] `python:3` says **Update available** in both lists, and only **Downloaded by Backyard** has an **Update** button. No
         image of your own is marked or listed there, and nothing was downloaded.

2. Set `python:3` as the default image of a repository and push a workflow with a long job. While it runs, choose **Update**.
   - [ ] The list above shows the download. Afterwards the mark is gone. The job goes on and passes, and `docker images --all`
         still has the ID from step 1.
   - [ ] Once the job is over, that ID is gone, and `docker images` has the new version of `python:3`.
3. Do step 1 again. Choose **Update**, and **Cancel** in the list above. Then turn the network off and choose **Update** again.
   - [ ] Each time a message says why it wasn't updated. The image keeps its ID, and **Delete** still works on it.
4. Do steps 1 and 2 once with Docker Desktop and its setting **Use containerd for pulling and storing images** off.
   - [ ] The same happens.
5. Log in to a registry with a private image that you added in Settings, and download it. Publish a newer version of it, quit Backyard
   and start it again.
   - [ ] Opening Settings may make the system ask about the keychain. The image says **Update available**, and **Update** works.
6. If you use Podman, do step 1 with it. In the commands, use `podman` instead of `docker`, and the full names
   `docker.io/library/python:3` and `docker.io/library/python:3.12`, because Podman gives a short one to an image of `localhost`.
   Write the ID into `images.json` in the form of the one that was there, with or without `sha256:`. `podman version` says
   which version the server has.
   - [ ] Before 6.2: `python:3` says **Could not check for updates**, and has no **Update** button.
   - [ ] 6.2 or newer: `python:3` says **Update available**. Choose **Update**. Afterwards the mark is gone, `podman images` has the
         new version of `python:3`, and `podman images --all` doesn't have the ID from step 1 any more.
7. Turn on **Update these images at night**. Do step 1 again, and publish another version of the private image
   from step 5. Let the Mac sleep over 2 o'clock at night, and wake it in the morning without opening Settings.
   - [ ] The Mac slept through the night. Within some minutes after it woke, the app's log says `updated python:3`.
   - [ ] The private image wasn't updated, and the system didn't ask about the keychain. The log says that the nightly update uses
         no login. After that, **Update** in Settings updates the image.

## X. Disk space limit (#69)

**This deletes images and caches.** Use a container engine without anything that you need, and one that the installed
Backyard doesn't use. The automated tests use a made-up engine, so only this shows that a real one makes space.

To get over the smallest maximum of 20 GB, make a cache large: let a workflow in `backyard-test` write a file of 21 GB with
`head -c 21G /dev/zero > /opt/backyard-ci/cache/large`. The disk of the engine needs room for it. Start Backyard at least 15
minutes before step 2.

1. Download two images in **Settings › Images**, and also get an image of your own with `docker pull alpine:3`.
   Choose 20 GB under **Disk space**.
   - [ ] The window asks and says that nothing has to go now. After **Set this maximum**, it shows what goes first later.
2. Run the workflow, and open **Settings** while it runs.
   - [ ] Nothing that the job uses goes. The job passes, and GitHub shows its result right away.
   - [ ] After the job, images and caches are below 20 GB in Settings. What was unused the longest went first, as the
         window said. That can be nearly everything, because the job used the large cache last.
   - [ ] `docker images` still has `alpine:3`, and `docker volume ls` all volumes that aren't Backyard's.
3. Run a workflow without the large file.
   - [ ] It downloads again what is gone, and passes.
4. Choose **No limit** and run the workflow with the large file again. Then choose 20 GB.
   - [ ] The window lists what would go, in order. **Leave it as it is** removes nothing.
   - [ ] After **Set this maximum**, what was listed goes.
5. Write a file of 19 GB instead and run the workflow again, so that Settings shows between 19 and 20 GB. Choose **Download**
   for an image that isn't there and has more than 250 MB.
   - [ ] The window warns with an estimate. **Don't download** downloads nothing, and **Download anyway** does.
6. Do steps 1 to 4 with a Docker older than version 29, and with Podman if you use it.
   - [ ] The caches have sizes, and the same happens.
7. Note the free space of the Mac before and after step 4, for example with `df -h /System/Volumes/Data`.
   - [ ] Write down whether macOS got the space back, and with which engine. Backyard promises nothing here.

## Clean up

- Unlink the installation in the app, or remove `backyard-test` from the App's installation.
- Settings › Disk space › **No limit**.
- Settings › Cache › **Clear**, and Settings › Downloaded by Backyard › **Prune unused**.
