import type { GithubRun, HistoryJob } from "../../api";
import { refusalText } from "../../shared/refusal-texts";

/** What the page can filter by. `other` has everything that fits none of the rest. */
export type ResultGroup = "running" | "passed" | "failed" | "cancelled" | "github" | "other";

export interface JobResult {
    group: ResultGroup;
    label: string;
    /** What the label leaves open. */
    note?: string;
    /** What the user can do about it. */
    fix?: string;
}

/** GitHub usually says the result within seconds after the runner has ended. */
const RESULT_WAIT_MS = 60_000;

const CANCELLED = "cancelled";

const CONCLUSIONS: Record<string, JobResult> = {
    success: { group: "passed", label: "Passed" },
    failure: { group: "failed", label: "Failed" },
    timed_out: { group: "failed", label: "Timed out" },
    startup_failure: { group: "failed", label: "Failed" },
    [CANCELLED]: { group: "cancelled", label: "Cancelled" },
};

export function jobResult(job: HistoryJob, now: number): JobResult {
    const { state } = job;
    switch (state.name) {
        case "preparing":
            return { group: "running", label: "Preparing" };
        case "running":
            return { group: "running", label: "Running" };
        case "notStarted":
            return {
                group: "github",
                label: "Didn't start",
                note: `The run went to GitHub instead. Reason: ${state.detail}`,
            };
        case "finished":
            if (wasCancelledToMove(job))
                return { ...movedNote(job), group: "github", label: "Moved to GitHub" };
            if (isResultDue(job, now)) return { group: "running", label: "Waiting for result" };
            return state.conclusion === null
                ? unknownResult(job)
                : { ...conclusionResult(state.conclusion), ...circumstances(job) };
    }
}

/** Nothing is known of how it ended there: the worker isn't told. */
export function githubRunResult({ reason }: GithubRun): JobResult {
    const { why, fix } = refusalText(reason);
    return { group: "github", label: "Went to GitHub", note: why, fix };
}

/** Cancelling is how the worker takes a run away from this machine. */
const wasCancelledToMove = ({ state, movedBecause }: HistoryJob): boolean =>
    movedBecause !== null &&
    state.name === "finished" &&
    (state.conclusion === null || state.conclusion === CANCELLED);

function movedNote({ movedBecause, interrupted }: HistoryJob): Pick<JobResult, "note" | "fix"> {
    if (movedBecause === null) return {};
    const { why, fix } = refusalText(movedBecause);
    return { note: interrupted ? `${INTERRUPTED} ${why}` : why, fix };
}

/** GitHub's word for how a job ended, in ours. */
export const conclusionResult = (conclusion: string): JobResult =>
    CONCLUSIONS[conclusion] ?? { group: "other", label: readable(conclusion) };

const INTERRUPTED = "Backyard was closed before this job ended.";

const unknownResult = ({ interrupted }: HistoryJob): JobResult => ({
    group: "other",
    label: "Unknown",
    note: `${interrupted ? `${INTERRUPTED} ` : ""}Open the job on GitHub to see how it ended.`,
});

/** What helps to understand how a job ended. */
function circumstances(job: HistoryJob): Pick<JobResult, "note" | "fix"> {
    const { state, interrupted, startedAt, movedBecause } = job;
    if (movedBecause !== null) return movedNote(job);
    if (state.name !== "finished" || state.conclusion !== CANCELLED) return {};
    if (interrupted) return { note: INTERRUPTED };
    return startedAt === null ? { note: "It was cancelled before it started here." } : {};
}

function isResultDue({ state, endedAt }: HistoryJob, now: number): boolean {
    const isOpen = state.name === "finished" && state.conclusion === null;
    return isOpen && endedAt !== null && now - endedAt < RESULT_WAIT_MS;
}

/** Whether time alone may have changed what the page says about the job since `then`. */
export const isOutdated = (job: HistoryJob, then: number, now: number): boolean =>
    jobResult(job, then).group === "running" || !isSameDay(then, now);

export const isSameDay = (a: number, b: number): boolean =>
    new Date(a).toDateString() === new Date(b).toDateString();

/** `action_required` → `Action required` */
function readable(conclusion: string): string {
    const words = conclusion.replaceAll("_", " ");
    return words.charAt(0).toUpperCase() + words.slice(1);
}

export const NOTHING = "–";

export const jobName = ({ name, jobId }: HistoryJob): string => name ?? `Job ${jobId}`;

export const runName = ({ workflowFile, runId }: GithubRun): string =>
    workflowFile ?? `Run ${runId}`;

/** Where a job or run belongs: repository, workflow, and which attempt if it isn't the first. */
export function originText(
    repository: string,
    workflow: string | null,
    runAttempt: number | null,
): string {
    const attempt = runAttempt !== null && runAttempt > 1 ? `attempt ${runAttempt}` : null;
    return [repository, workflow, attempt].filter((part) => part !== null).join(" · ");
}

const SHORT_COMMIT_LENGTH = 7;
export const shortCommit = (commit: string | null): string =>
    commit?.slice(0, SHORT_COMMIT_LENGTH) ?? "";

/** How long the job has been running, or ran. */
export function durationText({ startedAt, endedAt, state }: HistoryJob, now: number): string {
    const end = endedAt ?? (state.name === "running" ? now : null);
    return startedAt === null || end === null ? NOTHING : timeBetween(startedAt, end);
}

export function timeBetween(startedAt: number, end: number): string {
    // GitHub's clock and the one here may differ a little.
    const seconds = Math.max(0, Math.floor((end - startedAt) / 1000));
    const minutes = Math.floor(seconds / 60);
    const hours = Math.floor(minutes / 60);
    if (hours > 0) return `${hours} h ${minutes % 60} min`;
    return minutes > 0 ? `${minutes} min ${seconds % 60} s` : `${seconds} s`;
}

const TIME = new Intl.DateTimeFormat("en-GB", { hour: "2-digit", minute: "2-digit" });
const DAY = new Intl.DateTimeFormat("en-GB", { day: "numeric", month: "short" });

/** The time of day, with the date unless it is today. */
export function startText(startedAt: number, now: number): string {
    const time = TIME.format(startedAt);
    return isSameDay(startedAt, now) ? time : `${DAY.format(startedAt)}, ${time}`;
}

export function countText(shown: number, all: number): string {
    const entries = `${all} ${all === 1 ? "entry" : "entries"}`;
    return shown === all ? entries : `${shown} of ${entries}`;
}
