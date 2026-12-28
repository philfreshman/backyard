# GitHub App

backyard-ci talks to GitHub through its own GitHub App. The source of truth for its settings is
[`worker/src/github/app-manifest.ts`](../worker/src/github/app-manifest.ts); this page explains
them and how to register the App.

The App is registered as [Backyard CI](https://github.com/apps/backyard-ci); GitHub reserves the
plain name Backyard for the `backyard` account. Its `<worker-url>` is
`https://backyard-ci.philipswiezak.workers.dev`.

## Permissions

Repository permissions only. No organization or account permissions.

| Permission     | Access       | Why                                                                                                  |
| -------------- | ------------ | ---------------------------------------------------------------------------------------------------- |
| Actions        | Read & write | Read workflow runs, their jobs and where their logs are; cancel refused runs and re-run offline ones |
| Administration | Read & write | Generate just-in-time (JIT) runner configs for approved runs                                         |
| Contents       | Read         | Read the workflow files, and see which language the project uses                                     |
| Metadata       | Read         | Mandatory for every GitHub App                                                                       |

The worker uses Contents only when the linked device asks for the
[workflow check](workflow-check.md) or for a [workflow change](workflow-setup.md), with a token limited to that one repository. It reads the
files in `.github/workflows/` and lists the names in the main folder. Only if there are no workflows, it also
reads `package.json` for the [starter workflow](starter-workflow.md), and no other file. The files, and those names
that are on a fixed list, are passed on to the device and not stored
([security](security.md#which-files-backyard-reads)).

The worker looks for the jobs and logs of a run only when the linked device asks for them, with a token limited to that one
repository and to `actions: read`. It passes on where a log is and never reads it
([security](security.md#logs-of-runs-on-github)).

Events: `workflow_job` only.

## Settings

| Setting                                                | Value                                     |
| ------------------------------------------------------ | ----------------------------------------- |
| Webhook URL                                            | `<worker-url>/github/webhook`             |
| Webhook secret                                         | Random, stored as `GITHUB_WEBHOOK_SECRET` |
| Callback URL                                           | `<worker-url>/github/setup`               |
| Setup URL                                              | `<worker-url>/github/setup`               |
| Request user authorization (OAuth) during installation | On                                        |
| Where can this App be installed?                       | Any account                               |

With OAuth during installation enabled, GitHub sends the installer to the **callback URL** (with
`code` and `installation_id`) instead of the setup URL. The worker exchanges the code to learn
the installer's numeric GitHub user ID, which becomes the owner of the linked repository.

## Register the App

1. Deploy the worker once (`bun run --cwd worker wrangler deploy`) to get its
   URL, then print the settings for it:

   ```sh
   bun run --cwd worker app-manifest https://backyard-ci.<account>.workers.dev
   ```

2. On GitHub go to **Settings → Developer settings → GitHub Apps → New GitHub App** and fill in
   the values from the manifest (name, URLs, permissions, events, OAuth during installation).
   Generate a random webhook secret, for example with `openssl rand -hex 32`.
3. After creating the App, generate a client secret and a private key.
4. Store everything as Worker secrets. Never commit them; `.dev.vars` and `*.pem` are ignored.

   ```sh
   cd worker
   wrangler secret put GITHUB_APP_ID
   wrangler secret put GITHUB_APP_PRIVATE_KEY < backyard-ci.private-key.pem
   wrangler secret put GITHUB_WEBHOOK_SECRET
   wrangler secret put GITHUB_CLIENT_ID
   wrangler secret put GITHUB_CLIENT_SECRET
   ```

   Then delete the downloaded `.pem`. For local development copy
   [`worker/.dev.vars.example`](../worker/.dev.vars.example) to `worker/.dev.vars`.

5. Give the App the desktop app's logo (the manifest can't carry one): in the App's settings,
   under **Display information**, upload
   [`github-app-logo.png`](../desktop/src-tauri/icons/github-app-logo.png) and set the badge
   background colour to `#18181b`.

[`loadConfig`](../worker/src/config.ts) validates these secrets and fails with the names (never
the values) of any that are missing. The GitHub routes use it from #3 and #4 on.

## The App for pull requests

Opening pull requests ([how and why](pull-request.md)) takes a second App, so that the first one never
has to ask for write access. **It isn't registered yet.** Until it is, the app doesn't offer the
feature.

To register it, go to **Settings → Developer settings → GitHub Apps → New GitHub App**:

| Setting                                                | Value                                                                         |
| ------------------------------------------------------ | ----------------------------------------------------------------------------- |
| GitHub App name                                        | `Backyard CI Pull Requests`                                                   |
| Description                                            | Opens the pull request with a changed workflow file, when you ask Backyard to |
| Homepage URL                                           | `https://github.com/philfreshman/backyard`                                    |
| Callback URL                                           | Empty                                                                         |
| Expire user authorization tokens                       | On. New Apps no longer have this choice from 5 January 2027: it is always on  |
| Request user authorization (OAuth) during installation | Off                                                                           |
| Enable Device Flow                                     | **On**. The sign-in doesn't work without it                                   |
| Setup URL                                              | Empty                                                                         |
| Webhook › Active                                       | Off                                                                           |
| Where can this App be installed?                       | Any account                                                                   |

| Repository permission | Access       | Why                                                         |
| --------------------- | ------------ | ----------------------------------------------------------- |
| Contents              | Read & write | Read the file, make the commit and the branch               |
| Pull requests         | Read & write | Open the pull request, and find one that is open already    |
| Workflows             | Read & write | GitHub asks for it to change a file in `.github/workflows/` |
| Metadata              | Read         | Mandatory for every GitHub App                              |

No organization or account permissions, and no events. An organization's settings can stop
repository admins from installing an App with these permissions; an owner then has to approve it.

Then:

1. **Don't create a client secret or a private key.** The app needs neither. Without a private key
   nobody can act as the App itself, only as a user who signed in. GitHub may insist on a private key
   before the App can be installed; its documentation doesn't say. If it does, generate one and delete
   the downloaded `.pem` right away. GitHub keeps only the public half, so nobody can use the key then.
2. Copy the **Client ID** from the App's page (not the App ID). It is no secret. Put it into
   `PULL_REQUEST_CLIENT_ID` in [`desktop/src-tauri/src/main.rs`](../desktop/src-tauri/src/main.rs).
3. Look at the App's public link, `github.com/apps/<slug>`. If the slug isn't
   `backyard-ci-pull-requests`, change `PULL_REQUEST_APP_SLUG` next to it.
4. To try it before you change the code, start the app with the client ID in the environment:

   ```sh
   BACKYARD_CI_PULL_REQUEST_CLIENT_ID=<client-id> bun run --cwd desktop tauri dev
   ```

To switch the feature off again, make the client ID empty and release the app.

## GitHub App logo

[`github-app-logo.svg`](../desktop/src-tauri/icons/github-app-logo.svg) is the source of the
logo. After changing it, render it again from `desktop/src-tauri/icons`:

```sh
chromium --headless --window-size=1024,1024 --screenshot="$PWD/github-app-logo.png" \
  "file://$PWD/github-app-logo.svg"
```
