# backyard-ci docs

User guides and design notes live here. See the [root README](../README.md) for the architecture
overview.

- [Getting started](getting-started.md): link a repository and opt a workflow in
- [Security model](security.md): which runs reach your machine, what jobs can reach there, and what the worker stores
- [Setup guide](setup-guide.md): the five steps to the first job, and how the app notices that each is done
- [GitHub App](github-app.md): permissions, settings and how to register it
- [Linking](linking.md): how a repository gets linked to a device, and what is stored
- [Device connection](device-connection.md): WebSocket handshake, heartbeat, presence, job messages, and what the worker keeps for a device that is offline
- [pick endpoint](pick.md): how a run is assigned to your device or `ubuntu-latest`
- [Runners](runners.md): how a just-in-time runner is created for an approved job, and how runs are cancelled or re-run when it can't be
- [Workflow check](workflow-check.md): how the app tells whether a repository's workflows can use your machine
- [Workflow setup](workflow-setup.md): how the app works out the change that lets jobs run on your machine
- [Proposals by Claude](claude-proposals.md): how the app can ask your own Claude Code for a change that the fixed rules can't make, what is sent, and how the answer is checked
- [Starter workflow](starter-workflow.md): the workflow that the app suggests for a repository without one
- [Opening the pull request](pull-request.md): how the app can open the pull request for you, which access that takes, and why it is a second GitHub App
- [Desktop app](desktop.md): device key, linking from the dashboard, online status, tray, engine, images, jobs, job history, caches, the app's log and problem reports
- [The window's code](window.md): the parts of `desktop/src`, what each may import, how to look at it with made-up data, and where something new goes
- [Live log and saved logs](live-log.md): the log of a job while it runs and afterwards, search and export, how long logs stay, the logs of runs that went to GitHub, where the lines come from, and why it can't slow the job
- [Updates](updates.md): how the app updates itself, when it does, and how it checks an update
- [Releasing the action](releasing-action.md): how `action/` gets to the `backyard-ci` repository and the Marketplace
- [Installing the app](installing.md): the systems it runs on, the warning from Windows, and how to check a download
- [Releasing the app](releasing-app.md): how a version tag becomes the downloads for Mac, why there are none for Windows and Linux for now, and the signing secrets and the update key it needs
- [Website](website.md): the page with the download, how to put it online, and what to change after the first release
- [End-to-end test](e2e.md): the automated worker test and the manual checklist with the sample repository
