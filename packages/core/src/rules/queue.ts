import { type CapacitySettings, hasFreeSlot } from "./capacity.ts";

/** A job that waits for the Mac in GitHub's queue. */
export interface WaitingJob {
	/** GitHub's job id. */
	id: number;
	/** `owner/name`. */
	repo: string;
	/** When GitHub queued the job. */
	queuedAt: Date;
}

function olderFirst(a: WaitingJob, b: WaitingJob): number {
	return a.queuedAt.getTime() - b.queuedAt.getTime() || a.id - b.id;
}

/**
 * The order in which waiting jobs start: oldest first, across all repos, the
 * lower job id first when two were queued at the same time. Jobs of paused
 * repos are left out.
 */
export function queueOrder<Job extends WaitingJob>(
	jobs: readonly Job[],
	pausedRepos: ReadonlySet<string>,
): Job[] {
	return jobs.filter((job) => !pausedRepos.has(job.repo)).toSorted(olderFirst);
}

/** The waiting jobs to start now, in queue order, as many as slots are free. */
export function jobsToStart<Job extends WaitingJob>(
	jobs: readonly Job[],
	running: number,
	pausedRepos: ReadonlySet<string>,
	settings: CapacitySettings,
): Job[] {
	const started: Job[] = [];
	for (const job of queueOrder(jobs, pausedRepos)) {
		if (!hasFreeSlot(running + started.length, settings)) break;
		started.push(job);
	}
	return started;
}
