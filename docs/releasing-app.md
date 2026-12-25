# Releasing the app

Pushing a version tag such as `v0.1.0` builds the app for Mac (Apple silicon and Intel), signs it, and
publishes both installers on
[GitHub Releases](https://github.com/philfreshman/backyard/releases). Installed apps then
[update themselves](updates.md), once [updates are turned on](#turn-on-automatic-updates-once). The work
is done by [`release.yml`](../.github/workflows/release.yml).

## Windows and Linux are on hold

Until the app is released to the public, a release has no files for Windows and Linux. The code for both
stays, and so do the sections about them on this page. To bring both back, revert the pull request "ci:
release only the Mac app". That restores the jobs, the published files, their updates in
`desktop/scripts/update-manifest.ts`, and these docs. Then start the **Windows and Linux** workflow on
`development` in the Actions tab before the next release. Its run must be green.

## Make a release

1. Set the new version in `desktop/src-tauri/tauri.conf.json` and merge that to `development`. Then open a
   pull request from `development` to `main` and merge it with a merge commit. After a squash or a rebase, the
   next release would conflict with this one.
2. On a Mac, check that both installers still build from the new `main`, because CI doesn't build the Mac
   app. If they don't, the fix goes the same way as step 1.

   ```sh
   git switch main && git pull
   bun install
   bun run test:mac-installers
   ```

3. Before the first release in which the app can [ask Claude](claude-proposals.md): ask Anthropic whether an
   app may start the user's own Claude Code in the background.
   [Its rules](https://code.claude.com/docs/en/legal-and-compliance) allow running the unmodified program
   with the user's own login, but don't mention this case. Then try one real proposal with a Claude
   plan, as no test does that.
4. Check that a job runs in each of the [ten images in Settings](desktop.md#images-to-choose-from), because what is
   behind their names changes. The workflow **Catalogue images** does it on Intel and on ARM:

   ```sh
   gh workflow run catalogue-images.yml --ref main
   ```

   It runs the app's own containers and the real `actions/runner`, but the job is made up. If an image fails, replace
   it in `desktop/core/src/image_catalogue.rs`, or take the last version that worked. To try one image on your own machine,
   which downloads it and leaves it there:

   ```sh
   cd desktop
   BACKYARD_CI_CATALOGUE_IMAGE=python:3 cargo test -p backyard-core --test catalogue_image -- --ignored --nocapture
   ```

5. Tag the commit you tested with the same version and push the tag:

   ```sh
   git switch main
   git tag v0.1.0
   git push origin v0.1.0
   ```

6. Watch the **Release** run in the Actions tab. Most of the time goes into the builds and into
   waiting for Apple. The first check of a new app can take Apple much longer than later ones.
7. After the first normal release only: [switch the website to its downloads](website.md#after-the-first-release).

To try a release first, use a version like `0.1.0-beta.1` (tag `v0.1.0-beta.1`). It is published
as a pre-release, so the download links in [getting started](getting-started.md) don't change and
installed apps don't get it.

Once there is a .deb again: Linux sorts `0.1.0-beta.1` after `0.1.0`. So whoever tested a .deb is asked to
confirm a downgrade when they install the normal release with `sudo apt install ./Backyard-linux-x64.deb`.
That is fine.

## Change `main` between releases

For an urgent fix, or a change to the [website](website.md), that can't wait for the rest of `development`:

1. Branch off `main` and open the pull request against `main`. For a fix of the app, also set the new version.
2. For a fix of the app, go on with step 2 [above](#make-a-release).
3. Bring the change to `development` too: branch off `development`, run `git merge origin/main`, and merge
   that pull request with a merge commit.

## What the workflow does

| Job       | What it does                                                                           |
| --------- | -------------------------------------------------------------------------------------- |
| `check`   | Refuses a tag that isn't the app's version, and stops when a secret is missing         |
| `mac`     | Per processor: builds, signs, has Apple check the app and the installer, and checks it |
| `publish` | Checks the updates, then publishes the release, only after every other job succeeded   |

The names of the files have no version in them, so the links in
[getting started](getting-started.md) always lead to the newest release.

Once updates are turned on, each `mac` job also packs the app as an update (`….app.tar.gz`) and signs it
with the update key. `publish` then checks each update the way an installed app does: it must be signed with the key whose public half is in the app, for
exactly this version. If one isn't, nothing is published. Otherwise it writes `latest.json`, the file in
which installed apps find the release, with GitHub's list of what changed. Before updates are turned on,
all of this is left out.

Nothing is published before `publish`, and that job uploads the files to a draft that becomes
public once all of them are there. When a run fails, fix the cause and choose **Re-run failed
jobs**. That is also the answer when a `mac` job is cancelled after 15 minutes without having
started: GitHub had no Mac free. If the fix needs a new commit, delete the tag, bring the fix to
`main` as for [any release](#make-a-release), then tag that commit and push again:

```sh
git push --delete origin v0.1.0
git tag -d v0.1.0
```

From then on, a run that built the old commit refuses to publish, even when it is still busy or you
re-run it.

`bun run test:mac-installers` builds both installers and their updates on your own Mac without signing
them. It isn't part of CI, because GitHub often has no Mac free. Run it before a release, and after a
change to the app's Rust code, the Tauri settings or `release.yml`. If Rust can't build for one of the
processors yet, it tells you what to run. The files stay in `desktop/target`; nothing is installed.

For Windows and Linux, [`windows-linux.yml`](../.github/workflows/windows-linux.yml) does that. It runs
the tests on Windows, builds all installers, installs the Windows one, and starts the Linux ones on
several systems. Both systems are [on hold](#windows-and-linux-are-on-hold), so it only runs
when somebody starts it in the Actions tab. To check every pull request again, give it back its `push`
and `pull_request` triggers. Don't make its jobs required checks then: a pull request that doesn't change
the app skips them and would wait forever.

The AppImage is packed with programs that `desktop/scripts/fetch-appimage-tools.sh` downloads and
compares with known checksums. It says what to do after an update of Tauri. Tauri itself does the same
with the program that packs the Windows installer. Two things have no fixed version: the libraries inside
the AppImage come from Ubuntu when it is built, and WebView2 comes from Microsoft when it is installed.

Both `bun run test:mac-installers` and the release workflow run `desktop/scripts/check-mac-installer.sh`, which opens
the installer or the update and checks that the app is for the right processor and opens
`backyard-ci://` links. For a release it also requires the signature and Apple's approval (called
notarization), because Tauri only prints a warning when it skips them.

## Set up signing (once)

The secrets belong in the repository's `release` environment, not in the repository's own secrets.
Only runs for a tag that starts with `v` can use that environment, so a pull request never sees
them.

You need a paid membership of the [Apple Developer Program](https://developer.apple.com/programs/).
Run the `gh` commands below in a checkout of this repository, signed in with `gh auth login`.

| Secret                       | What it is                                                   |
| ---------------------------- | ------------------------------------------------------------ |
| `APPLE_CERTIFICATE`          | The Developer ID certificate with its private key, as base64 |
| `APPLE_CERTIFICATE_PASSWORD` | The password you chose when exporting that certificate       |
| `APPLE_API_ISSUER`           | The issuer ID of your App Store Connect API keys             |
| `APPLE_API_KEY`              | The key ID of the API key (the ID, not the key itself)       |
| `APPLE_API_KEY_P8`           | The API key itself: the full text of the `.p8` file          |

Automatic updates need two more, `TAURI_SIGNING_PRIVATE_KEY` and `TAURI_SIGNING_PRIVATE_KEY_PASSWORD`:
see [below](#turn-on-automatic-updates-once).

### The certificate

It proves the app comes from you. Only the account holder of the Apple Developer account can create
it. If Keychain Access › **My Certificates** already shows a **Developer ID Application**
certificate that is still valid, for example from another app, use that one and start at step 4.

1. In **Keychain Access**, choose **Certificate Assistant › Request a Certificate From a Certificate
   Authority**, enter your email address, choose **Saved to disk** and save the file.
2. In [Certificates, IDs & Profiles](https://developer.apple.com/account/resources/certificates/list),
   add a certificate of the type **Developer ID Application** and upload that file. Other types,
   such as Apple Development, don't work for downloads. If Apple asks for an intermediary, choose
   **G2 Sub-CA**: the previous one expires on February 1, 2027.
3. Download the certificate and open it, so it lands in your login keychain.
4. In Keychain Access › **My Certificates**, right-click **Developer ID Application: …**, choose
   **Export**, save it as `certificate.p12` and choose a password. Export only this one
   certificate.
5. Add both secrets. The second command asks for the password:

   ```sh
   base64 -i certificate.p12 | gh secret set APPLE_CERTIFICATE --env release
   gh secret set APPLE_CERTIFICATE_PASSWORD --env release
   ```

### The API key

The workflow uses it to send the app to Apple's check.

1. In App Store Connect, open
   [Users and Access › Integrations](https://appstoreconnect.apple.com/access/integrations/api). The
   first time, the account holder has to choose **Request Access** there and wait for Apple to
   approve it. Then add a **team key** with the **Developer** role. An individual key doesn't work
   here.
2. Copy the **Issuer ID** above the list and the **Key ID** of the new key.
3. Download the key (`AuthKey_….p8`). Apple offers the download only once.
4. Add the three secrets. The first two commands ask for the value:

   ```sh
   gh secret set APPLE_API_ISSUER --env release
   gh secret set APPLE_API_KEY --env release
   gh secret set APPLE_API_KEY_P8 --env release < AuthKey_XXXXXXXXXX.p8
   ```

Keep `certificate.p12` and the `.p8` file in a safe place such as a password manager, and delete
the copies on disk. Both `gh secret list --env release` and the environment's settings page show
which secrets are set, but never their values.

The certificate is valid for a limited time. When it expires, installed apps keep working, but a
new release needs a new certificate.

## Sign the Windows app (not done yet)

This matters once releases have [a Windows installer again](#windows-and-linux-are-on-hold).

Without a certificate, Windows [warns about the installer](installing.md#the-warning-from-windows), and
Smart App Control blocks it. The ways to change that, as of December 2026:

| Way                                                                                 | Cost                              | What to know                                                                                                                                                                                                                                                  |
| ----------------------------------------------------------------------------------- | --------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Stay unsigned                                                                       | Nothing                           | The warning comes back with every version                                                                                                                                                                                                                     |
| [SignPath Foundation](https://signpath.org/terms)                                   | Nothing                           | For open source with an approved licence. The project must already have releases and a reputation that can be checked. Each release is approved by hand, the project needs a page about its signing, and Windows shows "SignPath Foundation" as the publisher |
| [Certum Open Source Code Signing](https://shop.certum.eu)                           | €49 in the cloud, €69 with a card | For single developers too. Windows shows "Open Source Developer" and the name. GitHub's machines need the cloud version, because they can't read a card                                                                                                       |
| [Azure Artifact Signing](https://learn.microsoft.com/en-us/azure/artifact-signing/) | From $9.99 a month                | Works well from GitHub Actions. Single developers only in the US and Canada; organisations also in the EU, the UK and some other countries                                                                                                                    |
| Microsoft Store                                                                     | Not looked into                   | No warnings, but the app would need another package and Microsoft's review                                                                                                                                                                                    |

A certificate doesn't end the warning at once. Windows then shows the publisher's name, and stops warning
[after enough people have installed the app](https://learn.microsoft.com/en-us/windows/apps/package-and-deploy/smartscreen-reputation).
That also holds for the expensive "EV" certificates now.

We suggest staying unsigned for the first releases, because SignPath Foundation only takes projects that
already have some. After that, choose SignPath Foundation if its name as the publisher is fine, otherwise
Certum's cloud version. The signing belongs in the `windows` job that `release.yml` then has again,
where a comment marks the place: before the check, and before `sign-updates`, because a file that changes after that is refused
by installed apps.

## Turn on automatic updates (once)

Updates have a key pair of their own, apart from Apple's certificate. The private key signs each update.
The public key is built into the app, which refuses everything else. Until the public key is set, the
app doesn't look for updates and releases work without them.

> **Don't lose the private key or its password.** Installed apps accept only updates signed with it, and
> nobody can restore it. Without it, installed apps can never update again: every user would have to
> download the app by hand. Whoever else gets both can sign an update that installed apps accept.

1. In `desktop/`, create the key pair outside the repository. The command asks for a password; choose a
   long random one from your password manager. Don't leave it empty: the release check wants both.

   ```sh
   bun run tauri signer generate -w ~/backyard-update.key
   ```

2. Store the **contents of `~/backyard-update.key` and the password** in your password manager now, and
   keep a second copy somewhere that doesn't depend on it, such as an encrypted USB stick in a drawer.
   GitHub never shows a secret again, so it is no backup.
3. Add both to the `release` environment. The second command asks for the password:

   ```sh
   gh secret set TAURI_SIGNING_PRIVATE_KEY --env release < ~/backyard-update.key
   gh secret set TAURI_SIGNING_PRIVATE_KEY_PASSWORD --env release
   ```

4. Copy the one line in `~/backyard-update.key.pub` into `plugins.updater.pubkey` in
   `desktop/src-tauri/tauri.conf.json`, and merge that to `development`. The public key is no secret.
5. Delete the private key from the disk: `rm ~/backyard-update.key`.
6. Deploy the worker from the current `main`, so that it can hold back new runs while an app updates:
   `bun run --cwd worker wrangler deploy`. With an older worker, updates work too, but
   the app [waits longer](updates.md#with-an-older-server).
7. Release a version. It is the first one that can update itself. People who have an older one download
   it by hand once.

From then on, a release stops before anything is built if one of the two secrets is missing, and before
anything is published if an update isn't signed with the right key.

**Don't change the public key later.** Installed apps only know the old one, so they refuse everything
signed with a new key, and the release check can't notice that. Moving to a new key takes one version in
between that has the new public key but is signed with the old private key. The release check refuses
such a version today, so it would have to learn about it first.

## Check an update

Automated tests cover the signature, the choice of the moment and the swap of the app. What they can't
show is one real, signed version replacing another. Do this with the first two releases after updates
were turned on:

- [ ] Install the first of the two by hand and open **Settings › Updates**. It says that this is the
      newest version.
- [ ] Start a job that takes a few minutes, publish the second release and choose **Check now**, then
      **Update now**. The app says that it waits for the job, and new runs go to GitHub.
- [ ] The job ends as usual. The app then restarts, shows the new version, and is **Online** within a
      minute, without a question about the keychain.

## Check a release on a clean Mac

Use a Mac, or a new macOS virtual machine, that never had Backyard:

- [ ] Download the installer with a browser, open it and drag Backyard to Applications. Starting it
      shows only the question whether to open an app downloaded from the internet.
- [ ] Link a repository. GitHub's page leads back to the app, and the repository appears on the
      dashboard.

## Check a release on Windows and Linux

Skip this while both are [on hold](#windows-and-linux-are-on-hold).

CI installs and starts the app on both, but has no person, no GitHub account and no Docker with Linux
containers on Windows. Use a computer or a virtual machine that never had Backyard: once Windows 11, once
Ubuntu with the .deb, and once any Linux with the AppImage.

- [ ] Download the installer with a browser and install it as [described](installing.md). On Windows, the
      warning looks like the description, and **Run anyway** works.
- [ ] The app starts and shows the setup guide. The tray icon is there, its menu opens, and closing the
      window keeps the app running.
- [ ] Link a repository. GitHub's page leads back to the app, and the repository appears on the dashboard.
- [ ] Quit the app and start it again. It is **Online** and still linked, so it found its device key.
- [ ] With Docker Desktop (Windows) or Docker Engine (Linux) running, Settings › Container engine says
      **Connected**. The setup guide can start an engine that is stopped.
- [ ] Trigger a run. Its job runs on this machine and ends as it should.
- [ ] Turn the network off for a minute. The app comes back **Online** by itself.

After the second release with [updates turned on](#turn-on-automatic-updates-once):

- [ ] Windows and AppImage: start a job of a few minutes, then choose **Update now**. The job ends as usual,
      and only then the app restarts as the new version. It is **Online** and still linked. Windows shows no
      warning during this.
- [ ] .deb: Settings › Updates names the new version and leads to the download, and offers no automatic
      updates.
