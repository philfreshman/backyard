export interface RefusalText {
    /** One sentence that can follow "The run went to GitHub." */
    why: string;
    /** What helps, if anything does. */
    fix?: string;
}

const RE_RUN = 'choose "Re-run all jobs" on GitHub';
const START_AGAIN =
    "Start the workflow again. If it keeps happening, the server may have a problem.";

/**
 * A sentence for every reason in worker/src/pick/reasons.ts; a test compares the two. Some of them
 * can't reach the app today, because the server doesn't know whose run it is (docs/pick.md).
 */
const REFUSALS = new Map<string, RefusalText>(
    Object.entries({
        actor_not_owner: {
            why: "Someone else started it.",
            fix: "Only runs started by the person who linked the repository come to this machine. To get one here, push a commit with your own GitHub account, or start the workflow yourself.",
        },
        triggering_actor_not_owner: {
            why: "Someone else, or an app, started it again.",
            fix: `Only runs that you start come to this machine. To get this one here, ${RE_RUN} yourself.`,
        },
        fork_pull_request: {
            why: "It belongs to a pull request from a fork, and code from forks never runs here.",
            fix: "Push to a branch of the repository itself.",
        },
        device_offline: {
            why: "This machine was offline.",
            fix: `Make sure that this machine is awake and Backyard is running. To get this run here, ${RE_RUN}.`,
        },
        device_paused: {
            why: "This machine was getting ready to update Backyard and took no new runs.",
            fix: `Once the update is installed, ${RE_RUN} to get this run here.`,
        },
        device_lost: {
            why: "This machine lost its connection, so Backyard moved the run to GitHub.",
            fix: "Keep this machine awake and online, and Backyard running, while it has jobs.",
        },
        job_not_started: {
            why: "Its job didn't start on this machine in time, so Backyard moved the run to GitHub.",
            fix: "Check in Settings that the container engine is running. A large image can also take too long to download the first time.",
        },
        no_runner: {
            why: "Backyard's server couldn't prepare a runner for its job, so it moved the run to GitHub.",
            fix: START_AGAIN,
        },
        invalid_request: {
            why: "The workflow asks for an image whose name isn't valid.",
            fix: 'Correct "image" in the pick job of the workflow file.',
        },
        missing_token: {
            why: "Its pick job didn't prove which run it belongs to.",
            fix: 'Give the pick job the permission "id-token: write".',
        },
        invalid_token: {
            why: "Its pick job's proof of which run it belongs to wasn't valid.",
            fix: START_AGAIN,
        },
        not_linked: {
            why: "The repository isn't linked to a machine.",
            fix: "Link it on the dashboard.",
        },
        run_mismatch: {
            why: "What GitHub said about the run didn't fit the job that asked, so Backyard couldn't tell whose run it is.",
            fix: START_AGAIN,
        },
        error: {
            why: "Backyard's server couldn't check the run, for example because GitHub didn't answer.",
            fix: START_AGAIN,
        },
    }),
);

/** Why a run went to GitHub, in plain words. */
export const refusalText = (reason: string): RefusalText =>
    REFUSALS.get(reason) ?? {
        why: `Backyard's server gave the reason "${reason}", which this version of the app doesn't know.`,
        fix: "Update Backyard to read what it means.",
    };
