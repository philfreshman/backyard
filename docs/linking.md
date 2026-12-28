# Linking a repository to a device

Linking ties a GitHub App installation to one device and to the GitHub user who installed it.

## Flow

1. The dashboard's **Link repository** generates a random `state` (base64url, at most 128
   characters), remembers it, and opens `https://github.com/apps/<app>/installations/new?state=…`.
2. GitHub asks the user to authorize the App (OAuth during installation), then redirects to
   `GET <worker>/github/setup?installation_id=…&code=…&state=…`. Without `state` the worker
   answers `400`.
3. The worker exchanges the code for a user token, reads the user's numeric ID and checks
   (`GET /user/installations`) that the user can access that installation. The token is used for
   these calls only and never stored.
4. The worker stores a pending link under a random one-time **nonce** (valid 10 minutes) and
   redirects to `backyard-ci://linked?nonce=…&installation_id=…&state=…`.
5. The desktop app ignores the deep link unless `state` is one it started. Otherwise an attacker
   could send the user a setup URL carrying the attacker's own code and installation, and the
   user's device would end up running the attacker's jobs.
6. The desktop app confirms with `POST <worker>/links/confirm`:

   ```json
   { "nonce": "…", "publicKey": "<base64url raw Ed25519 key>", "signature": "<base64url>" }
   ```

   `signature` is the device's Ed25519 signature over `backyard-ci:link:<nonce>`. The nonce is
   spent by the first confirm attempt, valid or not. Answer: `201 {"installationId", "deviceId"}`.

## Unlinking

`POST <worker>/links/unlink` with

```json
{ "installationId": 555, "publicKey": "…", "timestamp": 1800000000000, "signature": "…" }
```

signed over `backyard-ci:unlink:<installationId>:<timestamp>` (epoch milliseconds, at most 5
minutes off the worker's clock). Only the device the installation is linked to can unlink it.

## Listing a link's repositories

`POST <worker>/links/repositories` with the same body as unlinking, signed over
`backyard-ci:repositories:<installationId>:<timestamp>`. The answer is always `200` (errors
aside) with one of:

- `{"state": "linked", "repositories": ["owner/name", …]}` for the linked device, read live from
  GitHub with a `metadata: read` installation token
- `{"state": "not_linked"}`: the installation isn't linked (anymore, e.g. the App was
  uninstalled)
- `{"state": "linked_elsewhere"}`: it is linked to another device

These are answers rather than `404`/`403`, so the app never drops a link because of an
unrelated error such as a worker that doesn't have this route yet.

## Reading a repository's workflows

`POST <worker>/links/workflows` with

```json
{
  "installationId": 555,
  "repository": "owner/name",
  "publicKey": "…",
  "timestamp": 1800000000000,
  "signature": "…"
}
```

signed over `backyard-ci:workflows:<installationId>:<repository>:<timestamp>`. The answer is
`200` with one of:

- `{"state": "linked", "defaultBranch": "main", "files": […]}` for the linked device: the `.yml`
  and `.yaml` files in `.github/workflows/` of the default branch, each `{"name", "text"}`, or
  `{"name", "skipped"}` with `too_large` or `too_many_files`. No workflow folder means no files.
  `defaultBranch` is missing if GitHub doesn't name it, and with an older worker.
  The answer also has `"project": {"files": ["package.json", "yarn.lock"]}`: which of a fixed list of names
  are in the main folder. Only if there are no workflow files, `project` also has `packageJson`, the text of
  `package.json`, unless it is larger than 256 KiB. `project` is missing if there are workflow files and
  GitHub didn't list the main folder. An older worker leaves it out if there are workflow files, or always.
- `{"state": "no_access"}`: the App isn't installed on this repository (anymore)
- `{"state": "not_linked"}` and `{"state": "linked_elsewhere"}`, as above

The worker reads the files with an installation token limited to this repository and
`contents: read`. It passes them on without storing or logging them. It reads at most 40 files,
256 KiB each and 2 MiB together, or `package.json` if there are none. If GitHub fails, the answer is `502`,
except for a main folder next to workflow files.

A worker that doesn't have this route yet answers `404`; the app then says that the worker has to
be updated. What the app does with the files: [workflow check](workflow-check.md) and
[starter workflow](starter-workflow.md).

## Logs of runs on GitHub

The app has no access to GitHub. So it asks the worker which jobs a run has there and where the log of a job is, and
then [downloads the log from GitHub itself](live-log.md#logs-of-runs-on-github). Both bodies also have
`installationId`, `repository`, `publicKey`, `timestamp` and `signature`, as above.

| Route                  | Also in the body   | Signed over                                                                        |
| ---------------------- | ------------------ | ---------------------------------------------------------------------------------- |
| `POST /links/run-jobs` | `runId`, `attempt` | `backyard-ci:run-jobs:<installationId>:<repository>:<runId>:<attempt>:<timestamp>` |
| `POST /links/job-log`  | `jobId`            | `backyard-ci:job-log:<installationId>:<repository>:<jobId>:<timestamp>`            |

If the app doesn't know the attempt, it leaves `attempt` out and signs `latest` in its place. The answer is `200` with
one of:

- `{"state": "linked", "jobs": [{"jobId", "name", "status", "conclusion", "startedAt", "completedAt"}], "total": 3}` for
  the jobs of a run. The worker reads at most 500 jobs, and `total` counts all of them.
- `{"state": "linked", "address": "https://…", "job": {…}, "steps": [{"name", "conclusion", "startedAt", "completedAt"}]}`
  for a log. GitHub gives out this address for about a minute, and it works without a login.
- `{"state": "not_finished"}`: the job isn't over, so GitHub has no log to hand out yet
- `{"state": "gone"}`: GitHub doesn't know the run or the job, or has deleted the log
- `{"state": "no_access"}`, `{"state": "not_linked"}` and `{"state": "linked_elsewhere"}`, as above

What GitHub doesn't say is missing, times are in milliseconds, and names are cut to 255 characters.

The worker checks the link first and asks GitHub only for the linked device, with an installation token limited to this
repository and to `actions: read`. So a device learns nothing about a repository that isn't linked to it, not even
whether it exists. The worker neither stores nor logs the address and never opens it. If GitHub fails, the answer is
`502`. As with the workflows, `404` means that the worker doesn't have these routes yet.

## Devices

A device ID is the base64url SHA-256 of the device's raw Ed25519 public key, so an ID can't be
claimed without the matching private key. Confirming a new link for an installation that is
already linked moves it to the confirming device.

## What the worker stores

In the `LinkRegistry` Durable Object (one instance, so every nonce is spent atomically):

| Key                 | Value                                                               |
| ------------------- | ------------------------------------------------------------------- |
| `installation:<id>` | installation ID, device ID, owner user ID                           |
| `device:<deviceId>` | device public key                                                   |
| `pending:<nonce>`   | installation ID, owner user ID, expiry (until confirmed or expired) |

A Durable Object alarm deletes pending links once they expire. No logins, tokens, emails or
repository contents are stored, including the workflow files and the addresses of logs that the worker passes on.
