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

## Where to put something new

- **A call to the Rust side:** its topic's file in `api/`, and into the interface there.
- **A page:** a folder in `features/`, a place in [`frame.ts`](../desktop/src/app/frame.ts), a name in
  [`navigation.ts`](../desktop/src/app/navigation.ts), and its creation in `app.ts`.
- **A helper:** `shared/` if it knows no feature, such as `format-bytes.ts`. Otherwise next to its users.
- **Styles:** the file of the topic, or `controls.css` when several pages use them.
