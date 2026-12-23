# Releasing the app

Pushing a version tag such as `v0.1.0` builds the Mac app for Apple silicon and Intel, signs it,
and publishes both installers on
[GitHub Releases](https://github.com/philfreshman/backyard/releases). The work is done by
[`release.yml`](../.github/workflows/release.yml).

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
as a pre-release, so the download links in [getting started](getting-started.md) don't change.

## What the workflow does

| Job       | What it does                                                                           |
| --------- | -------------------------------------------------------------------------------------- |
| `check`   | Refuses a tag that isn't the app's version, and stops when a secret is missing         |
| `mac`     | Per processor: builds, signs, has Apple check the app and the installer, and checks it |
| `publish` | Publishes the release, only after every `mac` job succeeded                            |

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

`pnpm test:mac-installers` builds both installers on your own Mac without signing them. It isn't part
of CI, because GitHub often has no Mac free. Run it before a release, and after a change to the
app's Rust code, the Tauri settings or `release.yml`. If Rust can't build for one of the processors
yet, it tells you what to run. The installers stay in `desktop/target`; nothing is installed.

Both that command and the release workflow run `desktop/scripts/check-mac-installer.sh`, which opens
the installer and checks that the app is for the right processor and opens `backyard-ci://` links.
For a release it also requires the signature and Apple's approval (called notarization), because
Tauri only prints a warning when it skips them.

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

## Check a release on a clean Mac

Use a Mac, or a new macOS virtual machine, that never had Backyard:

- [ ] Download the installer with a browser, open it and drag Backyard to Applications. Starting it
      shows only the question whether to open an app downloaded from the internet.
- [ ] Link a repository. GitHub's page leads back to the app, and the repository appears on the
      dashboard.
