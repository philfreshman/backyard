import type { JobLog, LogStep, LogStepState } from "../../api";
import { NOTHING, type ResultGroup, timeBetween } from "./job-history-texts";
import { withoutControls } from "./log-text";

export const STATE_LABELS: Record<LogStepState, string> = {
    pending: "Waiting",
    running: "Running",
    succeeded: "Passed",
    failed: "Failed",
    cancelled: "Cancelled",
    skipped: "Skipped",
    unknown: "Unknown",
};

/** Steps have the colors of the results in the list of jobs. */
export const STATE_GROUPS: Record<LogStepState, ResultGroup> = {
    pending: "github",
    running: "running",
    succeeded: "passed",
    failed: "failed",
    cancelled: "cancelled",
    skipped: "github",
    unknown: "other",
};

export const stepName = ({ name }: LogStep): string =>
    name === null ? "Step without a name" : withoutControls(name);

/** How long the step has been running, or ran. */
export function stepTime({ state, startedAt, endedAt }: LogStep, now: number): string {
    const end = endedAt ?? (state === "running" ? now : null);
    if (startedAt === null || end === null || state === "skipped") return NOTHING;
    return timeBetween(startedAt, end);
}

/** What is wrong with the whole log, whatever step is chosen. */
export function logNote({ state, isIncomplete }: JobLog): string {
    if (state === "waiting") return "The runner is starting. Its first step shows up here soon.";
    if (state === "unavailable") {
        return "Backyard can't read the log of this job. You can see it on GitHub.";
    }
    if (isIncomplete) {
        return "Lines can be missing in this log, because Backyard didn't get all of it before the job was gone or the app quit. GitHub has the whole log.";
    }
    return "";
}

/** What to say in place of a step's lines. */
export function noLinesText({ state }: LogStep): string {
    if (state === "pending") return "This step hasn't started yet.";
    if (state === "skipped") return "This step was skipped.";
    if (state === "running") return "This step hasn't printed anything yet.";
    return "Backyard has no lines of this step.";
}

export function newLinesText(count: number): string {
    if (count <= 0) return "";
    return count === 1 ? "1 new line" : `${count} new lines`;
}

/** `count` is how many lines the app had to let go of at the start of a step. */
export function missingLinesText(count: number): string {
    if (count === 0) return "";
    const lines = count === 1 ? "line of this step is" : `${count} lines of this step are`;
    return `The first ${lines} missing, because it printed more than Backyard keeps. GitHub has them.`;
}
