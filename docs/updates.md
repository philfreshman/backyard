# Updates of the app

The app finds new versions by itself, installs them and restarts. It never stops a job for that, and
it installs only what the Backyard project signed. This works on a Mac, on Windows, and on Linux with the
AppImage. Where the app can't replace itself, it tells you about a new version and links to the download
([below](#on-each-system)).

**New releases are only for Mac for now**, so an app on Windows or Linux finds no update. What this page
says about them holds once they have downloads again.

Updates are **off until the project has a key to sign them with**
([how to create it](releasing-app.md#turn-on-automatic-updates-once)). Until then **Settings ›
Updates** says so and links to the downloads.

## What you see

**Settings › Updates** shows the version you have, what an update is waiting for, and what changed.

- **Install updates automatically** is on by default. When it is off, the app only tells you about a
  new version, and installs it once you choose **Update now**.
- **Update now** doesn't wait for a quiet moment: new runs go to GitHub from then on, and the app
  updates as soon as the jobs it already has are done.
- **Keep taking jobs** calls that off. The update then waits for a quiet moment again, or for your click
  if automatic updates are off.

The dashboard and the tray menu mention an update only when it needs you or keeps new runs away. If the
window was closed when the app restarted, it stays closed.

## When the app updates

The app looks for a new version ten seconds after it starts and then every six hours. It downloads the
update right away, but installs it only when a restart takes nothing away from anyone:

1. **Nothing is unfinished here.** That counts running jobs, results that the worker hasn't received
   yet, image downloads, an engine that is being started, and requests such as opening a pull request.
2. **No job is on its way.** A run that `pick` has approved can still send jobs, also a while after its
   last one. The worker knows, so the app asks it.
3. **You aren't using the window.** It hasn't been in front for half an hour.

Asking the worker also stops new runs, in the same step ([pausing](device-connection.md#pausing)). So
no run can slip in between the answer and the restart. If a run is still open, nothing is stopped.

Installing can take a while, for example when macOS asks for a password. So before the restart, the app
checks again that nothing is unfinished and no job is on its way. If a run came in meanwhile, the app
stops new ones and finishes that one first. The dashboard says so.

### If there is never a break

After **four hours** without such a moment, the app stops taking new runs. They go to GitHub, and the
[`pick` step](pick.md) gives `device_paused` as the reason. The app waits for the runs it already has,
whether you use the window or not, and then updates. If they aren't done after **six hours**, it takes
new runs again and starts over with waiting.

The app can't stay stuck like that. A pause ends when the connection does, and after five minutes unless
the app asks again. So after a crash or a lost network, the machine takes runs as before.

### Offline

If the machine has been offline for ten minutes, the worker has given its open runs to GitHub, so nothing
is on its way any more. The app still finishes the jobs that are running here, and then updates.

### With an older server

The app and the worker are updated separately. An older worker can neither say which runs are open nor
hold back new ones. The app then updates once it has heard of no run for half an hour. A run that is
approved at the very moment of the restart goes to GitHub if its job doesn't start in time. An older app
never pauses, so it works with a newer worker as before.

## How an update is checked

The app asks GitHub for the file `latest.json` of the newest release. It names the version, what changed,
and for each system the download and its signature. The app refuses a download

- that was changed or has no signature,
- that was signed with another key than the public key built into the app,
- that was signed for another version than the one announced, so nobody can pass off an old version as
  a new one.

It never goes back to an older version, and offers test versions such as `0.2.0-beta.1` only to those who
already use one. GitHub's `latest` address leaves test versions out, so from a test version you get
the next normal release.

The text about what changed is shown as plain text: nothing in it can run or load.

The updates themselves are found, checked and installed by
[Tauri's updater](https://v2.tauri.app/plugin/updater/).

## On each system

| Installed as                                                    | How an update is installed                                                                   |
| --------------------------------------------------------------- | -------------------------------------------------------------------------------------------- |
| Mac app                                                         | The new app is unpacked on the same disk, and macOS swaps the two in one step                |
| Windows installer                                               | The app starts the new installer, which ends the app, replaces its files and starts it again |
| AppImage                                                        | The new file is written next to the old one and takes its name in one step                   |
| .deb                                                            | By hand. The package belongs to the system, and replacing it needs an administrator          |
| Windows or AppImage, in a folder that your account can't change | By hand                                                                                      |

On Windows nothing can run after the installer has started, because it ends the app. So everything the app
does before a restart, such as asking whether a job is on its way, is done before that.

If Windows blocks the installer, or it stops halfway, the app may not start again. Nothing in it can notice
that. Install the newest version by hand then; the key and the settings are still there.

## When something goes wrong

| What happens                                   | What the app does                                                                                             |
| ---------------------------------------------- | ------------------------------------------------------------------------------------------------------------- |
| The check or the download fails                | Tries again after 5 minutes, then after 10, 20 and so on                                                      |
| The new version isn't there for your system    | Says so in **Settings › Updates** and keeps looking. This is so on Windows and Linux for now                  |
| The download is refused                        | Installs nothing, says so on the dashboard, and looks again at the next check                                 |
| The disk is full, or the app can't be replaced | Keeps the version you have. It tries this update again only when you ask                                      |
| The old version starts again after an update   | Says so, and tries this update again only when you ask, so it doesn't restart over and over                   |
| Your account can't write to the app's folder   | Doesn't install by itself. **Update now** makes macOS ask for an administrator's password                     |
| The app runs from the disk image               | Asks you to move it to the Applications folder. The same goes for a copy that macOS runs from a hidden folder |

On a Mac and with an AppImage, the app you have stays complete until the new one takes its place.

Your device key and your settings stay. A Mac's keychain gives the key to the new version without a
question, because it is signed by the same developer. Windows and Linux don't tell programs of the same
user apart.

If you delete a release on GitHub, apps that already downloaded it still install it. Publish a newer
version instead.

## In the code

- `desktop/core/src/activity.rs` counts what is unfinished.
- `desktop/core/src/jobs` counts each job and each download for a run before the updates hear of it.
- `desktop/core/src/updates/` decides when to update, and keeps `update.json` in the app's data folder
  while an update is being installed.
- `desktop/src-tauri/src/updater/` connects that to Tauri's updater, with a file for each system. Its tests
  run the real one against a local server.
- `desktop/core/src/app_image.rs` replaces an AppImage.
- `worker/src/devices/session.ts` holds back new runs.
