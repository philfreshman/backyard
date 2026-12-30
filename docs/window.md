# The window's code

The window of the desktop app is TypeScript without a framework, in `desktop/src`. The Rust side does the work; the
window asks it for data, shows the answer, and passes on what the user clicks.

## Parts

| Part        | What it has                                                                               | May import                                            |
| ----------- | ----------------------------------------------------------------------------------------- | ----------------------------------------------------- |
| `main.ts`   | The start: gives the real calls to the window, and loads the styles                       | `api`, `app`, `styles`                                |
| `app/`      | The frame with the sidebar, switching pages, and the connections between the pages        | `api` (types), `shared`, `features`                   |
| `features/` | One folder per topic: `dashboard`, `guide`, `runs`, `settings`, `updates`, `workflows`    | `api` (types), `shared`, and the features named below |
| `shared/`   | Helpers that know no feature                                                              | `api` (types)                                         |
| `api/`      | Every call to the Rust side and every event from it, one file per topic, with their types | Nothing else of the window                            |
| `styles/`   | The styles, one file per topic; `index.css` puts them in order                            |                                                       |

Two features have parts that others show. Both use nothing of another feature themselves:

- `workflows` checks a workflow file and sets it up. `dashboard`, `guide` and `runs` use it.
- `updates` shows and installs updates of the app. `dashboard` and `settings` use it.

[`architecture.test.ts`](../desktop/test/architecture.test.ts) fails when an import breaks these rules. If a feature
needs another one for a good reason, change the list in the test and this page.

## Rules

- **Calls come in as a parameter.** Only `main.ts` uses the real `tauriApi`. Everything else gets an object with the
  calls that it needs, such as `EngineApi`, so a test can pass a fake.
- **Features don't know the page they are on.** They report what happened through callbacks such as `onLinks`, and
  [`app.ts`](../desktop/src/app/app.ts) decides what the other pages do with it.
- **Every page is a [`Page`](../desktop/src/shared/page.ts).** `setShown` tells it when it comes into view and when
  another one covers it, so it can stop asking for news that nobody sees. A page passes it on to those of its parts
  that need it.
- **Texts and decisions stand apart from the page** where there are many, as in `job-history-texts.ts` and
  `guide-steps.ts`. They can be tested without a page.

## Look at the window

`bun run dev` in `desktop/` serves the real window with made-up data at <http://localhost:5173/dev/>, so nobody has
to start the app to see a change. The slash at the end matters: without it, Vite serves the app's own page, which
can't start in a browser because the Rust side is missing.

- **Dashboard:** repositories whose workflow is ready, needs a fix, isn't set up, or is missing. To see the change of
  a workflow, open `ci.yml` of `octo-org/mobile-app`, tick `test` and press **Show the change**. With `browsers` ticked
  as well, it offers to ask Claude. `octo-org/handbook` and `octo-lab/parser` offer an image that fits.
- **Runs:** jobs that passed, failed, were cancelled and are running, each with a log, and a run that went to GitHub.
  The step "Print odd lines" of the passed job has the lines from
  [`log-lines.json`](../desktop/test/support/log-lines.json).
- **Settings:** an update that waits (**Update now** brings it to the dashboard too), and images in every state,
  also one that has an update and one that couldn't be checked for updates.
  Under them you can add one: `ubuntu:24.04`, `nginx:alpine` and `octo-org/private` are refused, and every other name
  passes after a few seconds.
  Under **Disk space**, 20 GB can't be met, 50 GB makes some things go, and from 100 GB on nothing has to go. What
  goes stays in the list, as in the first minutes after the start of the app. With one of these two set, a
  download and an update ask first.
- **Setup guide:** set aside at first, so the dashboard offers to go on with it. `?guide=open` at the end of the
  address starts with the guide, and `?guide=closed` hides the offer.

What a button changes is gone when the page is loaded again. Buttons that would open GitHub, copy a text or save a
file have no effect, even where the window says that they did it. Only the sign-in for pull requests goes on, as if you
had typed the code on GitHub.

The code is in [`desktop/dev`](../desktop/dev): `data/` has what the window shows, and `api/` answers the calls, with
one file per topic as in `src/api`. The answers have the types of the real calls, so `bun run typecheck` fails here
when a call is new, gone or renamed, or when it needs an answer that the made-up one doesn't give. Nothing in `src`
may import this folder, and the build of the app leaves it out.

## Where to put something new

- **A call to the Rust side:** its topic's file in `api/`, and into the interface there. Then a made-up answer in
  `desktop/dev/api`.
- **A page:** a folder in `features/`, a place in [`frame.ts`](../desktop/src/app/frame.ts), a name in
  [`navigation.ts`](../desktop/src/app/navigation.ts), and its creation in `app.ts`.
- **A helper:** `shared/` if it knows no feature, such as `format-bytes.ts`. Otherwise next to its users.
- **Styles:** the file of the topic, or `controls.css` when several pages use them.
