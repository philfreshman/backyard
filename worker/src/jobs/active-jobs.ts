import type { JobStatusMessage } from "../devices/protocol";
import type { RunRef } from "../github/app-client";
import type { MoveReason } from "../pick/reasons";
import type { Move } from "./recovery";

/** A job handed to the device must start within this time. */
export const START_TIMEOUT_MS = 10 * 60_000;
/** How long a device may be offline before its runs are re-run on GitHub. */
export const OFFLINE_GRACE_MS = 2 * 60_000;

export interface TrackedJob extends RunRef {
    jobId: number;
    /** Missing in jobs stored before #56. */
    runAttempt?: number;
}

/** A run to re-run on GitHub, and why. */
export type RunToMove = RunRef & { move?: Move };

interface StoredJob extends TrackedJob {
    dispatchedAt: number;
    running: boolean;
}

const PREFIX = "job:";
const OFFLINE_SINCE = "offline-since";

/**
 * Jobs a device has been given and not finished, in the device's Durable Object storage.
 * Decides which runs need recovering: jobs that never started, and all jobs once the device has
 * been offline for longer than the grace period.
 */
export class ActiveJobs {
    constructor(
        private readonly storage: DurableObjectStorage,
        private readonly now: () => number = () => Date.now(),
    ) {}

    async track(job: TrackedJob): Promise<void> {
        await this.storage.put<StoredJob>(key(job.jobId), {
            ...job,
            dispatchedAt: this.now(),
            running: false,
        });
    }

    /** Stops tracking a job and returns it, if it was tracked. */
    async take(jobId: number): Promise<TrackedJob | undefined> {
        const job = await this.storage.get<StoredJob>(key(jobId));
        if (!job) return undefined;
        await this.storage.delete(key(jobId));
        const { dispatchedAt: _dispatchedAt, running: _running, ...tracked } = job;
        return tracked;
    }

    /** Stops tracking a job, e.g. one the device never received. */
    async forget(jobId: number): Promise<void> {
        await this.storage.delete(key(jobId));
    }

    async update({ jobId, action }: Pick<JobStatusMessage, "jobId" | "action">): Promise<void> {
        if (action === "completed") {
            await this.storage.delete(key(jobId));
            return;
        }
        const job = await this.storage.get<StoredJob>(key(jobId));
        if (job && action === "in_progress")
            await this.storage.put(key(jobId), { ...job, running: true });
    }

    /** Removes and returns the runs that need recovering now. */
    async due(online: boolean): Promise<RunToMove[]> {
        const jobs = [...(await this.jobs()).values()];
        const offlineSince = await this.noteOnline(online, jobs.length > 0);
        const now = this.now();
        const deviceGone = offlineSince !== undefined && now >= offlineSince + OFFLINE_GRACE_MS;
        const due = jobs.filter(
            (job) => deviceGone || (!job.running && now >= job.dispatchedAt + START_TIMEOUT_MS),
        );

        await this.storage.delete(due.map((job) => key(job.jobId)));
        return runsOf(due).map((job) =>
            runToMove(job, deviceGone ? "device_lost" : "job_not_started"),
        );
    }

    /** When `due` may next return something. */
    async nextCheck(): Promise<number | undefined> {
        const jobs = [...(await this.jobs()).values()];
        const offlineSince = await this.storage.get<number>(OFFLINE_SINCE);
        const times = jobs
            .filter((job) => !job.running)
            .map((job) => job.dispatchedAt + START_TIMEOUT_MS);
        if (offlineSince !== undefined && jobs.length > 0)
            times.push(offlineSince + OFFLINE_GRACE_MS);
        return times.length > 0 ? Math.min(...times) : undefined;
    }

    /** Remembers since when the device has been offline; returns that time. */
    private async noteOnline(online: boolean, hasJobs: boolean): Promise<number | undefined> {
        if (online || !hasJobs) {
            await this.storage.delete(OFFLINE_SINCE);
            return undefined;
        }
        const since = (await this.storage.get<number>(OFFLINE_SINCE)) ?? this.now();
        await this.storage.put(OFFLINE_SINCE, since);
        return since;
    }

    private jobs(): Promise<Map<string, StoredJob>> {
        return this.storage.list<StoredJob>({ prefix: PREFIX });
    }
}

const key = (jobId: number) => `${PREFIX}${jobId}`;

/** One job of each run. */
const runsOf = (jobs: TrackedJob[]): TrackedJob[] => [
    ...new Map(jobs.map((job) => [job.runId, job])).values(),
];

export const runToMove = (
    { runId, repository, installationId, runAttempt }: TrackedJob,
    reason: MoveReason,
): RunToMove => ({
    runId,
    repository,
    installationId,
    ...(runAttempt === undefined ? {} : { move: { fromAttempt: runAttempt, reason } }),
});
