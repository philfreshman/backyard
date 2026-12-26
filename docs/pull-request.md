# Opening the pull request

After [workflow setup](workflow-setup.md) showed you a change, the app can open the pull request with
it for you. This is optional. Copying the new file into GitHub's editor keeps working and needs no
extra access.

**It is off for now.** It needs a second GitHub App that isn't registered yet, and until its client ID
is in the app, there is no button. [GitHub App](github-app.md#the-app-for-pull-requests) says how to
register it.

## How it goes

1. **Open the pull request for me** is below **Copy the new file and open GitHub**, on the dashboard
   and in the [setup guide](setup-guide.md).
2. The first time, the app says which access GitHub will ask for and why. Nothing is sent before you
   choose **Go on to GitHub**.
3. The app shows a code. You type it on github.com and allow the access. Only ever type a code there
   that the app shows you: someone who gets you to type theirs gets your access.
4. The App also has to be installed on the repository. If it isn't, the app says so and opens the page
   where you choose repositories. In an organization, an owner may have to approve it.
5. The app opens the pull request. You look at it on GitHub and merge it.

Later pull requests take one click. **Settings › Pull requests** shows who is signed in and signs out.

### What is in it

A new branch from the newest commit of the default branch, with one commit that changes one file. The
app reads the file at that commit first. If it isn't the file you saw the change for, nothing is
opened, and the app shows the change for the new file.

### Its own run may come to your machine

The app acts in your name. GitHub
[attributes](https://docs.github.com/en/apps/creating-github-apps/authenticating-with-a-github-app/authenticating-with-a-github-app-on-behalf-of-a-user)
what an App does that way to the user, so the pull request is yours, and its run should count as
started by you. This hasn't been tried on GitHub yet.

If the workflow runs for pull requests or for pushes to any branch, that run already uses the changed
file. [`pick`](pick.md) sends it to your machine only if the person who started it is the one who
linked the repository to Backyard. So if you sign in here with that same account, the ticked jobs can
run **on your machine** before you merge. With another account they run on GitHub.

## When it doesn't work

| What happens                                              | What the app does                                                |
| --------------------------------------------------------- | ---------------------------------------------------------------- |
| The file changed on GitHub since you saw the change       | Opens nothing and shows the change for the new file              |
| You click again, or the pull request is open already      | Shows that pull request                                          |
| That pull request has something else in it by now         | Leaves it alone and opens a new one                              |
| A branch from an earlier try has exactly this change      | Uses it                                                          |
| A branch with that name has something else                | Leaves it alone and takes the next name, up to five              |
| The App isn't installed, or an owner hasn't approved it   | Says so and opens the page where you choose repositories         |
| You can't write to the repository                         | Says so                                                          |
| The organization wants you to sign in to it first         | Says so                                                          |
| The repository is archived, or was renamed or moved       | Says so                                                          |
| The file is a link to another file                        | Says so. A file that is marked as executable stays that way      |
| A rule for branches forbids the new branch                | Shows what GitHub said. A protected default branch is no problem |
| GitHub refuses the pull request after the branch was made | Removes the branch, or names it if that fails                    |
| Only GitHub's answer got lost                             | Looks for the pull request before it removes anything            |
| You took the access away on GitHub, or it expired         | Asks you to sign in again                                        |
| The app quits halfway                                     | The branch may stay. The next click for the same change uses it  |

The commit exists before the branch does, so the branch never shows up without the change.

## Why a second App

Checked in GitHub's documentation in December 2026.

**A GitHub App's permissions are the same for everyone who installs it.** The App
[has one set of permissions](https://docs.github.com/en/apps/creating-github-apps/registering-a-github-app/choosing-permissions-for-a-github-app),
and none of them can be optional. If Backyard CI asked for write access, every new user would have to
grant it, and everyone who has it installed would be asked to approve it. So the existing App stays as
it is, and only people who want this feature meet the second one.

A pull request for a workflow file
[needs](https://docs.github.com/en/rest/authentication/permissions-required-for-github-apps) write
access to Contents, Workflows and Pull requests. There are three ways to get it:

|                               | A second App, key on Backyard's server                                       | **A second App, sign-in on your machine**                                                                         | Your GitHub CLI                                                                                                  |
| ----------------------------- | ---------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------- |
| What a leak could do          | The server's key can write to the code of **everyone** who installed the App | One person's sign-in can write to the repositories that person chose, until they sign out or take the access away | One person's sign-in can write to **all** their repositories, and no part of it expires after hours              |
| What Backyard's server can do | Write to everybody's code                                                    | Nothing new                                                                                                       | Nothing new                                                                                                      |
| What you do                   | Install the App                                                              | Install the App and type a code once                                                                              | Install `gh`, sign in, and maybe add the `workflow` permission                                                   |
| Which repositories            | The ones you choose                                                          | The ones you choose, as far as you can write there yourself                                                       | All of yours                                                                                                     |
| Workflow files                | With the Workflows permission                                                | With the Workflows permission                                                                                     | Only with the `workflow` scope, which `gh` [doesn't always ask for](https://cli.github.com/manual/gh_auth_login) |
| Author                        | The App                                                                      | You                                                                                                               | You                                                                                                              |
| The pull request's own run    | Started by the App, so it goes to GitHub                                     | Should count as started by you, so it can come to your machine                                                    | Should count as started by you, so it can come to your machine                                                   |

The app uses the second way, because Backyard's server gets no write access to anybody's code, and a
leak stays with one person and the repositories they chose. The GitHub CLI would need no App at all,
but its sign-in opens much more than this needs, and many people don't have it.

**Is that in proportion?** It replaces one paste. In return, a sign-in on your machine can change every
file of the chosen repositories, including workflows. The access is as narrow as GitHub allows, but it
can't be limited to one file. That is why it stays off until somebody decides for it, and why the app
never needs it.

## The sign-in

- The app uses GitHub's
  [device flow](https://docs.github.com/en/apps/creating-github-apps/authenticating-with-a-github-app/generating-a-user-access-token-for-a-github-app),
  which GitHub recommends for desktop apps. It needs only the App's client ID, which is no secret. No
  client secret or private key exists for this App.
- The tokens are in the operating system's keychain, in an entry of their own. They are never in
  files, logs or error messages, and the window's JavaScript never gets them. Backyard's server
  doesn't see them either.
- An access token works for 8 hours. The app renews it when you open a pull request, at most 6 months
  after the last time. After that you sign in again.
- **Sign out** forgets the tokens and asks GitHub to
  [revoke them](https://docs.github.com/en/rest/credentials/revoke). GitHub accepts the request without
  saying whether it worked, and may send you a mail about it. If GitHub can't be reached, the app tells
  you to revoke the access there.
- If the keychain is locked or you don't allow the app to read it, the app says so and opens nothing.
- Signing out doesn't uninstall the App from your repositories. That is a separate step on GitHub.
- The app sends the tokens only to `github.com` and `api.github.com`, follows no redirects, and only
  changes a repository that is linked to this device.

## For developers

- [`desktop/core/src/pull_request`](../desktop/core/src/pull_request): `sign_in.rs` has the device flow
  and the tokens, `github.rs` the requests, and `open.rs` the steps to a pull request and the reasons
  for a refusal. `PullRequests` in `mod.rs` puts them together and does one pull request at a time.
- The tests in `desktop/core/tests/pull_request_*.rs` run against a made-up GitHub. Nothing there has
  a real token.
- [`pull-request.ts`](../desktop/src/features/workflows/pull-request.ts) is the part of the window,
  `pull-request-settings.ts` the card in the settings.
- To try another App, set `BACKYARD_CI_PULL_REQUEST_CLIENT_ID` and `BACKYARD_CI_PULL_REQUEST_APP_SLUG`
  ([desktop app](desktop.md#development-settings)).
