# Starter workflow

A repository without any workflow has no jobs that could run on your machine. For such a repository
the app suggests a first workflow that runs the tests and already has the `pick` job. It does so in the
[setup guide](setup-guide.md) and on the dashboard.

## How it goes

1. The app shows the whole file, says which languages it is for, and what you have to fill in
   yourself. Backyard hasn't tried the file with your code, so look through the commands.
2. **Create this file on GitHub** opens GitHub's page for a new file on the default branch, with the
   name `.github/workflows/ci.yml` and the content filled in. You commit it there yourself, so the app
   needs no new permission.
3. Once the file is on the default branch, the guide goes on by itself. On the dashboard, choose
   **Check again**.

If the address would get longer than 2000 characters, the app fills in only the name, copies the
file, and you paste it. Four or more languages are usually too long, three sometimes. With an older worker that doesn't name
the default branch, it copies the file and opens GitHub's page for new workflows instead. The address
holds nothing but the file that you saw.

## What it suggests

The app looks at the names in the main folder of the repository. Each language gets one job. A single
one is called `test`; several are called `node`, `python`, `ruby`, `go` and `rust`.

| Language                 | Recognised by                                    | Version                                | Tests                                                           |
| ------------------------ | ------------------------------------------------ | -------------------------------------- | --------------------------------------------------------------- |
| JavaScript or TypeScript | `package.json`                                   | `.nvmrc`, or the latest LTS            | the script `test` in `package.json`                             |
| Python                   | `pyproject.toml`, `setup.py`, `requirements.txt` | `.python-version`, or the latest       | `python -m pytest`                                              |
| Ruby                     | `Gemfile`                                        | `.ruby-version`, or the latest         | `rspec` if there is an `.rspec`, `rake` if there's a `Rakefile` |
| Go                       | `go.mod`                                         | the one in `go.mod`                    | `go test ./...`                                                 |
| Rust                     | `Cargo.toml`                                     | stable, or the one in `rust-toolchain` | `cargo test --workspace`                                        |

- **Package manager:** the field `packageManager` in `package.json` decides, then the lock file: pnpm,
  Yarn, Bun, or else npm. If there is a lock file, exactly what it says is installed.
- **Bun:** the workflow sets up Bun in the version that `package.json` names, or the latest. It doesn't set
  up Node.js, so `.nvmrc` has no effect. Scripts that need Node.js get the one that is already there.
- **Python:** installs `requirements.txt` if there is one, or else the project itself, and pytest. Test
  tools that are only listed as extras or dependency groups have to be added by hand.
- **No tests found:** if `package.json` has no `test` script (or only the one from `npm init`, which
  always fails), or a `Gemfile` comes with neither `.rspec` nor `Rakefile`, the file has a line to
  replace with your command.
- **No language recognised:** a general file with such a line. The same goes for projects that are only
  in subfolders, and for an older worker that can't tell. The app says which of these it is.
- **Java** isn't recognised yet. Which Java version a project needs is only in its build file, in many
  different ways, and the image for jobs on your machine comes without Maven and Gradle.

The workflow runs for pushes to the default branch and for pull requests. If the name of that branch has
invisible characters or symbols such as emoji, it runs for every push. The jobs can only read the
repository, and `pick` can only prove which run is asking.

## For developers

- `suggest_starter` in [`desktop/core/src/workflow/starter`](../desktop/core/src/workflow/starter) is
  a pure function: names and `package.json` in, file out. It adds the `pick` job with `propose_setup`, so
  it is the same as in a [changed workflow](workflow-setup.md).
- [`workflow_create.rs`](../desktop/core/src/workflow_create.rs) builds the address. GitHub's
  documentation doesn't mention the parameters `filename` and `value` of its page for a new file. When
  tried without signing in, addresses of about 6000 characters worked, 7000 and 8000 gave a server error,
  and 9000 gave `414`. Windows opens none over 2083.
- [`starter-workflow.ts`](../desktop/src/features/workflows/starter-workflow.ts) is the view for both pages.
- The worker decides which names it passes on, in
  [`project-files.ts`](../worker/src/github/project-files.ts). A new language needs its names there.

Every variant has a small sample project in
[`desktop/core/tests/starters`](../desktop/core/tests/starters), with the workflow that the app should
suggest for it. The tests compare the two and check the file with actionlint.
[`starter-samples.yml`](../.github/workflows/starter-samples.yml) runs the steps on GitHub's runner
and in the default image for jobs on your machine, on Intel and ARM, whenever a sample changes. In the
image it first removes the tools that GitHub's runner shares with it, as your machine doesn't have
them. It leaves out `pick`, which would ask the real Backyard. No sample has a `rust-toolchain` file.
