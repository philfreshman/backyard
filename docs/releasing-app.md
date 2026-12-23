# Releasing the Mac app

Pushing a version tag runs [the release workflow](../.github/workflows/release.yml). It builds one
installer for Apple silicon and Intel Macs, signs it with a Developer ID, has Apple notarize it
(check it for malware) and attaches it to a draft release.

## Release a version

1. Set `version` in `desktop/src-tauri/tauri.conf.json` and merge to `main`.
2. Tag that commit and push the tag. The tag is `v` followed by the version:

   ```sh
   git tag v0.1.0
   git push origin v0.1.0
   ```

3. Download the installer from the draft release and try it on a Mac that never had Backyard:
   - macOS only asks whether to open an app downloaded from the internet, and doesn't block it.
   - **Link repository** works, including the `backyard-ci://` link that leads from GitHub back to
     the app.
4. Publish the release.

## Secrets

They live in the `release` environment of this repository, which only `v*` tags may use. You need a
paid Apple Developer account for them.

| Secret                       | What it holds                                                      |
| ---------------------------- | ------------------------------------------------------------------ |
| `APPLE_CERTIFICATE`          | The Developer ID Application certificate and key, `.p12` in base64 |
| `APPLE_CERTIFICATE_PASSWORD` | The password chosen when exporting the `.p12`                      |
| `APPLE_API_KEY_P8`           | The contents of the App Store Connect API key file                 |
| `APPLE_API_KEY`              | The key's ID                                                       |
| `APPLE_API_ISSUER`           | The issuer ID                                                      |

To set them:

1. In Keychain Access, under **My Certificates**, export only the **Developer ID Application**
   certificate as a `.p12` file with a password.
2. In App Store Connect, under **Users and Access → Integrations → App Store Connect API**, create
   a **team** key with the **Developer** role (individual keys can't notarize). Download its `.p8`
   file, which is offered only once, and note the key ID and issuer ID.
3. Store them. The last three commands ask for the value:

   ```sh
   base64 -i certificate.p12 | gh secret set APPLE_CERTIFICATE --env release
   gh secret set APPLE_API_KEY_P8 --env release < AuthKey_KEYID.p8
   gh secret set APPLE_CERTIFICATE_PASSWORD --env release
   gh secret set APPLE_API_KEY --env release
   gh secret set APPLE_API_ISSUER --env release
   ```

4. Delete the `.p12` file, and keep the `.p8` file somewhere safe.

The certificate expires in January 2028. Replace `APPLE_CERTIFICATE` before then.
