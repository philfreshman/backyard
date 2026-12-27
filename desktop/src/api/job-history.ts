import { on } from "./events";
import { invoke } from "./invoke";

/** How far a job got; the states of desktop/core/src/history/record.rs. */
export type JobState =
    | { name: "preparing" }
    | { name: "running" }
    /** `conclusion` is GitHub's result, null while (or if) nobody has said it. */
    | { name: "finished"; conclusion: string | null }
    | { name: "notStarted"; detail: string };

/** A job that came to this machine. Times are in ms; an older worker leaves out the names. */
export interface HistoryJob {
    runId: number;
    jobId: number;
    runAttempt: number | null;
    /** `owner/name` */
    repository: string;
    workflow: string | null;
    name: string | null;
    branch: string | null;
    commit: string | null;
    arrivedAt: number;
    startedAt: number | null;
    endedAt: number | null;
    state: JobState;
    /** Backyard was closed before the job ended. */
    interrupted: boolean;
    /** Why the server started the job's run again on GitHub (docs/pick.md), if it did. */
    movedBecause: string | null;
    /** The one its container started in, null until then or if an older version of the app ran it. */
    image: string | null;
}

/** A run that went to GitHub, although its workflow asks for this machine. */
export interface GithubRun {
    runId: number;
    /** Null if an older worker told of it. */
    runAttempt: number | null;
    /** `owner/name` */
    repository: string;
    /** Null if someone else started the run, or it is from a fork. */
    workflowFile: string | null;
    /** A reason of docs/pick.md, or one that a newer worker knows. */
    reason: string;
    refusedAt: number;
}

export interface JobHistory {
    /** Newest first. */
    jobs: HistoryJob[];
    /** Newest first. */
    githubRuns: GithubRun[];
    keptDays: number;
    /** The saved history couldn't be read when the app started, so it began a new one. */
    wasUnreadable: boolean;
}

/** The jobs that this machine ran, and the runs that went to GitHub. The app records them, whether or not the window is open. */
export interface JobHistoryApi {
    jobHistory(): Promise<JobHistory>;
    /** A job arrived, a run went to GitHub, or something about one changed. */
    onJobHistoryChanged(listener: () => void): Promise<void>;
}

export const jobHistoryApi: JobHistoryApi = {
    jobHistory: () => invoke("job_history"),
    onJobHistoryChanged: (listener) => on("job-history-changed", listener),
};
