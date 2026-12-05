# CLAUDE.md

@AGENTS.md

[AGENTS.md](AGENTS.md) is the guide for every agent in this repo: what Backyard is, the commands, the gates, the rules and the git workflow. The line above loads it for Claude Code. This file holds only the notes for Claude.

## Commands

See [AGENTS.md, "Commands"](AGENTS.md#commands).

## Working with me

- I am a web developer (TypeScript, React, bun, Vite). I don't know Swift. Prefer stacks I can read and maintain.
- Plain, direct language. Explain a technical term briefly when you need one.
- When several decisions need my input, ask them one at a time as clickable choices, recommended option first. Then write the results into `docs/overview.md` once.
- Docker on the Mac is OrbStack.

## Things learned in my other repos

- **"Flaky" Playwright tests are usually the wrong server.** A preview server without `--strictPort` moves to the next free port, and Playwright then tests whatever else answers (often another worktree's build). Always use `--strictPort`, and check the port with `lsof -ti:<port> -sTCP:LISTEN` before believing a strange failure.
- **The Claude desktop app's Browser pane pauses animation when hidden** (`document.hidden` is true, `requestAnimationFrame` stops). Screenshots then show only the first frame. Don't judge live updates (like a following log) from a screenshot of a hidden pane.
