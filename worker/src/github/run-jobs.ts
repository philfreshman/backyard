import { detail, timestamp, withoutMissing } from "./optional-fields";

/** With 100 jobs a page. Real runs are far below it. */
export const MAX_JOB_PAGES = 5;
/** GitHub's own limit is lower. The app takes no more either. */
const MAX_STEPS = 1000;

const COMPLETED = "completed";

/** One job of a run, for the user to choose from. Passed on and never stored. */
export interface RunJob {
    jobId: number;
    name?: string;
    /** `queued`, `in_progress`, `completed` or one of GitHub's rarer words. */
    status?: string;
    /** How it ended, e.g. `success` or `failure`. Missing while it hasn't. */
    conclusion?: string;
    /** In ms, like every time here. */
    startedAt?: number;
    completedAt?: number;
}

export interface RunJobs {
    jobs: RunJob[];
    /** How many there are, also those beyond the limit. */
    total: number;
}

/** GitHub's log has no marks for the steps, so the app needs their times to find them in it. */
export interface JobStep {
    name?: string;
    conclusion?: string;
    startedAt?: number;
    completedAt?: number;
}

/**
 * Where a job's log is. For about a minute, whoever has `address` can read the log without a login:
 * pass it on, never store or log it.
 */
export interface JobLogAddress {
    address: string;
    job: RunJob;
    steps: JobStep[];
}

/** Why there is a job but no log to hand out. */
export type NoLog = "not_finished" | "gone";

/** The fields of GitHub's answers about jobs that are used here. */
export interface JobPayload {
    id: number;
    name?: unknown;
    status?: unknown;
    conclusion?: unknown;
    started_at?: unknown;
    completed_at?: unknown;
    steps?: Omit<JobPayload, "id" | "steps">[];
}

export const isFinished = (job: JobPayload): boolean => job.status === COMPLETED;

export const toRunJob = (job: JobPayload): RunJob => ({
    jobId: job.id,
    ...withoutMissing({ status: detail(job.status), ...outcomeOf(job) }),
});

export const toSteps = ({ steps = [] }: JobPayload): JobStep[] =>
    steps.slice(0, MAX_STEPS).map((step) => withoutMissing(outcomeOf(step)));

const outcomeOf = (payload: Omit<JobPayload, "id" | "steps">) => ({
    name: detail(payload.name),
    conclusion: detail(payload.conclusion),
    startedAt: timestamp(payload.started_at),
    completedAt: timestamp(payload.completed_at),
});
