# GitHub access

Part of Backyard's design docs; the [index in overview.md](overview.md#index) lists every section and the file that holds it.

- **The app** uses one fine-grained personal access token, stored encrypted with a key the keychain holds (see ["Storage"](storage.md#storage)). A fine-grained token reaches only the repos chosen when it is made, with only the permissions chosen there. It needs Actions, Administration and Secrets (each read and write) and Metadata (read-only) on every repo Backyard serves.
- **`RUNNER_STATUS_TOKEN`** in each repo is a separate token with only "Administration: read" (and Metadata). It can read but change nothing: no settings, no runners, no code. It is one token for all repos Backyard serves, so a copy leaked from any one repo, public or private, reads the runner lists, the other read-only administration data (such as settings) and the metadata of every one of them, the private ones included.

From the milestone 2 spike (#13): the app needs a fine-grained token with Actions, Administration and Secrets (each read and write) and Metadata (read-only) on the repos it serves; `RUNNER_STATUS_TOKEN` needs Administration (read-only) and Metadata only. Every endpoint the design uses works with fine-grained tokens, so no classic token is needed. The catch is "Administration: write": runners need it, and it also lets the token change settings and delete the repo (see ["Security"](security.md)). Every call tried: [spikes.md, point 6](spikes.md#point-6-token-permissions-13).

## Calls the app makes

Every call and the permission it needs, from [GitHub's list of permissions per endpoint](https://docs.github.com/en/rest/authentication/permissions-required-for-fine-grained-personal-access-tokens) (read 2026-12-06). All of them work with fine-grained tokens. The app's GitHub adapter makes no other call. The gates adapter makes two more, without a token: it reads the runner's SHA-256 from the release notes of `actions/runner` and downloads the runner from that release (see the end of this section).

| What for | Endpoint | Permission |
|:--|:--|:--|
| Polling: waiting runs | `GET /repos/{owner}/{repo}/actions/runs?status=queued` and `?status=in_progress` | Actions: read |
| Polling: their jobs (status, labels, the runner that took a job), also those on GitHub-hosted runners, for the history | `GET /repos/{owner}/{repo}/actions/runs/{run_id}/jobs` | Actions: read |
| Trust check (event, head repository), run links; whether a run cancelled on quit has completed, so it can be re-run | `GET /repos/{owner}/{repo}/actions/runs/{run_id}` (also in the runs list) | Actions: read |
| A job's details and result; how a job sent to GitHub ended, once its run has left the poll | `GET /repos/{owner}/{repo}/actions/jobs/{job_id}` | Actions: read |
| A job's log after it ended, if the copy failed | `GET /repos/{owner}/{repo}/actions/jobs/{job_id}/logs` | Actions: read |
| Cancel an untrusted run; cancel waiting runs on quit; cancel a run from the job detail | `POST /repos/{owner}/{repo}/actions/runs/{run_id}/cancel` | Actions: write |
| Re-run the drained runs on quit | `POST /repos/{owner}/{repo}/actions/runs/{run_id}/rerun` | Actions: write |
| Gate status, one-time runners that never got a job | `GET /repos/{owner}/{repo}/actions/runners` | Administration: read |
| One-time runner per job | `POST /repos/{owner}/{repo}/actions/runners/generate-jitconfig` | Administration: write |
| Register a gate (`config.sh --token`) | `POST /repos/{owner}/{repo}/actions/runners/registration-token` | Administration: write |
| Remove a gate (`config.sh remove --token`) | `POST /repos/{owner}/{repo}/actions/runners/remove-token` | Administration: write |
| Delete a registration (a one-time runner without a job, a gate whose folder is gone) | `DELETE /repos/{owner}/{repo}/actions/runners/{runner_id}` | Administration: write |
| Whether the gates need a newer runner, every 12 hours (see ["Updating the runner"](job-flow.md#gate-runners-the-mac-accepts-work-signal)) | `GET /repos/actions/runner/releases` | None: `actions/runner` is public, and a fine-grained token reads every public repo |
| "Require approval for all outside collaborators" (optional, public repos only; a private repo answers 422) | `PUT /repos/{owner}/{repo}/actions/permissions/fork-pr-contributor-approval` | Administration: write |
| Set `RUNNER_STATUS_TOKEN`: the repo's key to encrypt it with | `GET /repos/{owner}/{repo}/actions/secrets/public-key` | Secrets: read |
| Token status on the Repos screen: is the secret set | `GET /repos/{owner}/{repo}/actions/secrets/RUNNER_STATUS_TOKEN` | Secrets: read |
| Set `RUNNER_STATUS_TOKEN` | `PUT /repos/{owner}/{repo}/actions/secrets/RUNNER_STATUS_TOKEN` | Secrets: write |
| Add a repo: does it exist, is it public | `GET /repos/{owner}/{repo}` | Metadata: read |
| API budget | The `x-ratelimit-*` headers of every answer, 304s included (no call of its own) | none |
| Action archives for the cache (see ["The job image"](docker.md#the-job-image)) | `GET /repos/{owner}/{repo}/tarball/{ref}` of the action's repo | none for public actions: a fine-grained token can read every public repo ([GitHub docs](https://docs.github.com/en/authentication/keeping-your-account-and-data-secure/managing-your-personal-access-tokens), read 2026-12-06) |

The app makes these calls through the GitHub adapter in `packages/core/src/adapters/github/`: an interface (`github.ts`, which lists the permission each method needs), its Octokit implementation, and a fake in memory for the tests of the code that uses it. The interface knows nothing about authentication: the Octokit implementation asks for the token of the repo before each call, so a new token takes effect at once, and a GitHub App could hand out the installation token of the repo's owner the same way. The adapter's errors name the request and GitHub's answer, never the token, and Octokit's console logging is off. A secret's value is encrypted for GitHub with a libsodium sealed box (`libsodium-wrappers`, the library GitHub's docs use), as Node has no XSalsa20-Poly1305 of its own. The polling requests are conditional (see ["One fresh container per job"](job-flow.md#one-fresh-container-per-job)); the rate limit comes from the headers of every answer, so `GET /rate_limit` is not needed. Recording the jobs `pick-runner` sent to GitHub adds no request to a round: the jobs lists the poll reads hold them already. It adds one `GET …/actions/jobs/{job_id}` for each such job that was still running when its run left the poll, usually a run's last job, and at most 5 in a row when GitHub does not answer (see ["The job loop"](job-flow.md#the-job-loop)).

The gates adapter (`packages/core/src/adapters/gates/`) gets the runner program from `actions/runner`, a public repo, so it sends no token: the release notes of the version it installs come from `GET https://api.github.com/repos/actions/runner/releases/tags/v{version}` (no permission; GitHub allows 60 such calls an hour without a token, and the app makes one per runner update), and the package from the release's download link on `github.com`. The registration and remove tokens of the gates come from the GitHub adapter.

`pick-runner`, with `RUNNER_STATUS_TOKEN`, makes one call: `GET /repos/{owner}/{repo}/actions/runners` (Administration: read).

## Token setup

Both tokens are made by hand in GitHub: fine-grained tokens cannot be created through the API. On github.com: profile picture > Settings > Developer settings > Personal access tokens > Fine-grained tokens > Generate new token ([GitHub docs](https://docs.github.com/en/authentication/keeping-your-account-and-data-secure/managing-your-personal-access-tokens)).

**Backyard app token**

- Token name: `backyard`. Resource owner: my account. Expiration: a date (at most 366 days); the app warns before it ends.
- Repository access: "Only select repositories", every repo Backyard serves. A repo added to Backyard later must be added to the token too (edit the token; it keeps its value).
- Repository permissions:

  | Permission | Access | Why |
  |:--|:--|:--|
  | Actions | Read and write | Read: find the jobs waiting for the Mac (each repo's queued and in-progress runs and their jobs), check that their runs are trusted, and read a job's result and, if the copy failed, its log. Write: cancel an untrusted run, or a run I cancel in the job detail; on quit, cancel the runs still waiting for the Mac and re-run them |
  | Administration | Read and write | Read: list the repo's runners (gate status, one-time runners that never got a job). Write: create one-time runners, get the tokens that register and remove a gate, delete runner registrations, and turn on "Require approval for all outside collaborators" for a public repo |
  | Secrets | Read and write | Read: the repo's public key, which encrypts a secret before it is sent, and whether `RUNNER_STATUS_TOKEN` is set. Write: set `RUNNER_STATUS_TOKEN` |
  | Metadata | Read-only | Every fine-grained token has it; GitHub selects it by itself. Read the repo itself (whether it exists, whether it is public) |

- Account permissions: none.
- Pre-filled form (the repositories are still chosen by hand; [URL parameters](https://docs.github.com/en/authentication/keeping-your-account-and-data-secure/managing-your-personal-access-tokens)): `https://github.com/settings/personal-access-tokens/new?name=backyard&description=Backyard+app&expires_in=366&actions=write&administration=write&secrets=write&metadata=read`

**`RUNNER_STATUS_TOKEN`**

- Token name: `backyard-runner-status`. Resource owner: my account. Expiration: a date (at most 366 days); the app warns before it ends, because an expired one sends every job to GitHub without an error.
- Repository access: "Only select repositories", the same repos as the app token.
- Repository permissions:

  | Permission | Access | Why |
  |:--|:--|:--|
  | Administration | Read-only | `pick-runner` lists the repo's runners to see whether its gate is online |
  | Metadata | Read-only | Every fine-grained token has it; GitHub selects it by itself |

- Account permissions: none.
- Pre-filled form: `https://github.com/settings/personal-access-tokens/new?name=backyard-runner-status&description=Backyard+pick-runner&expires_in=366&administration=read&metadata=read`
- I give it to the app once. The app keeps it encrypted like its own token and writes it into the `RUNNER_STATUS_TOKEN` secret of each repo it adds, and of every repo again when I give it a new one. One token serves all repos: a secret leaked from one repo can read the runner lists and other read-only administration data of the others, but change nothing and read no code.
