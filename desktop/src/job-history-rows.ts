import type { GithubRun, HistoryJob, JobHistory, RepositoryPage } from "./api";
import {
    durationText,
    githubRunResult,
    isOutdated,
    isSameDay,
    jobName,
    type JobResult,
    jobResult,
    NOTHING,
    originText,
    runName,
    shortCommit,
} from "./job-history-texts";

/** What the page shows of a job or of a run that went to GitHub. */
export interface HistoryRow {
    /** Stays the same while the entry changes. */
    key: string;
    /** Null for a run that went to GitHub. */
    jobId: number | null;
    repository: string;
    name: string;
    origin: string;
    branch: string;
    commit: string;
    /** Where it is on GitHub. */
    page: RepositoryPage;
    startedAt: number;
    /** What the list is sorted by, in ms. */
    listedAt: number;
    result(now: number): JobResult;
    time(now: number): string;
    /** Whether time alone may have changed what there is to say since `then`. */
    isOutdated(then: number, now: number): boolean;
}

/** Jobs and runs together, newest first. */
export function historyRows({ jobs, githubRuns }: JobHistory): HistoryRow[] {
    const rows = [...jobs.map(jobRow), ...githubRuns.map(githubRunRow)];
    rows.sort((a, b) => b.listedAt - a.listedAt);
    return rows;
}

export const jobKey = (jobId: number): string => `job-${jobId}`;

const jobRow = (job: HistoryJob): HistoryRow => ({
    key: jobKey(job.jobId),
    jobId: job.jobId,
    repository: job.repository,
    name: jobName(job),
    origin: originText(job.repository, job.workflow, job.runAttempt),
    branch: job.branch ?? NOTHING,
    commit: shortCommit(job.commit),
    page: { name: "job", runId: job.runId, jobId: job.jobId },
    startedAt: job.startedAt ?? job.arrivedAt,
    listedAt: job.arrivedAt,
    result: (now) => jobResult(job, now),
    time: (now) => durationText(job, now),
    isOutdated: (then, now) => isOutdated(job, then, now),
});

const githubRunRow = (run: GithubRun): HistoryRow => ({
    key: `run-${run.runId}-${run.runAttempt ?? "unknown"}`,
    jobId: null,
    repository: run.repository,
    name: runName(run),
    origin: originText(run.repository, null, run.runAttempt),
    branch: NOTHING,
    commit: "",
    page: { name: "run", runId: run.runId },
    startedAt: run.refusedAt,
    listedAt: run.refusedAt,
    result: () => githubRunResult(run),
    time: () => NOTHING,
    isOutdated: (then, now) => !isSameDay(then, now),
});
