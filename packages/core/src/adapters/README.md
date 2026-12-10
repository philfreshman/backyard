# adapters

The outside world: GitHub (Octokit), Docker (dockerode), runner processes, storage, the clock. Each adapter is passed in, never reached globally, so tests can use fakes.

May import: `rules`. See "Zones inside core" in [docs/app.md](../../../../docs/app.md#zones-inside-core).
