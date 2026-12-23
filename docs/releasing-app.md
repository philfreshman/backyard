# Releasing the app

Pushing a version tag such as `v0.1.0` builds the Mac app for Apple silicon and Intel, signs it,
and publishes both installers on
[GitHub Releases](https://github.com/philfreshman/backyard/releases). Installed apps then
[update themselves](updates.md), once [updates are turned on](#turn-on-automatic-updates-once). The work
is done by [`release.yml`](../.github/workflows/release.yml).

## Make a release

1. Set the new version in `desktop/src-tauri/tauri.conf.json` and merge that to `main`.
2. On a Mac, run `pnpm test:mac-installers` on that commit. CI doesn't build the Mac app, so this is
   what shows that both installers still build.
3. Tag the merged commit with the same version and push the tag:

   ```sh
   git switch main && git pull
   git tag v0.1.0
   git push origin v0.1.0
   ```

4. Watch the **Release** run in the Actions tab. Most of the time goes into the two builds and into
   waiting for Apple. The first check of a new app can take Apple much longer than later ones.

To try a release first, use a version like `0.1.0-beta.1` (tag `v0.1.0-beta.1`). It is published
as a pre-release, so the download links in [getting started](getting-started.md) don't change and
installed apps don't get it.

## What the workflow does

| Job       | What it does                                                                           |
| --------- | -------------------------------------------------------------------------------------- |
| `check`   | Refuses a tag that isn't the app's version, and stops when a secret is missing         |
| `mac`     | Per processor: builds, signs, has Apple check the app and the installer, and checks it |
| `publish` | Checks the updates, then publishes the release, only after every `mac` job succeeded   |

Once updates are turned on, each `mac` job also packs the app as an update (`….app.tar.gz`) and signs it
with the update key. `publish` then checks each update the way an installed app does: it must be signed
with the key whose public half is in the app, for exactly this version. If one isn't, nothing is
published. Otherwise it writes `latest.json`, the file in which installed apps find the release, with
GitHub's list of what changed. Before updates are turned on, all of this is left out.

Nothing is published before `publish`, and that job uploads the files to a draft that becomes
public once all of them are there. When a run fails, fix the cause and choose **Re-run failed
jobs**. That is also the answer when a `mac` job is cancelled after 15 minutes without having
started: GitHub had no Mac free. If the fix needs a new commit, delete the tag, then tag that
commit and push again:

```sh
git push --delete origin v0.1.0
git tag -d v0.1.0
```

From then on, a run that built the old commit refuses to publish, even when it is still busy or you
re-run it.

`pnpm test:mac-installers` builds both installers and their updates on your own Mac without signing
them. It isn't part of CI, because GitHub often has no Mac free. Run it before a release, and after a
change to the app's Rust code, the Tauri settings or `release.yml`. If Rust can't build for one of the
processors yet, it tells you what to run. The files stay in `desktop/target`; nothing is installed.

Both that command and the release workflow run `desktop/scripts/check-mac-installer.sh`, which opens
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
   pnpm tauri signer generate -w ~/backyard-update.key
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
   `desktop/src-tauri/tauri.conf.json`, and merge that to `main`. The public key is no secret.
5. Delete the private key from the disk: `rm ~/backyard-update.key`.
6. Deploy the worker from the current `main`, so that it can hold back new runs while an app updates:
   `pnpm --filter @backyard-ci/worker exec wrangler deploy`. With an older worker, updates work too, but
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
