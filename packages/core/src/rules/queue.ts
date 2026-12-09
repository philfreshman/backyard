import {
	type CapacitySettings,
	hasFreeSlot,
	type JobLoad,
} from "./capacity.ts";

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

/** What the app knows about the jobs for the Mac, across all repos. */
export interface QueueState<Job extends WaitingJob = WaitingJob> {
	/** Jobs labelled `backyard` that GitHub lists as queued. */
	queued: readonly Job[];
	/** Job containers, runners that have not taken a job yet included. */
	running: number;
	/**
	 * Per repo (`owner/name`), the runners started that have not taken a job
	 * yet. Their jobs stay queued on GitHub for a few seconds after the start.
	 */
	runnersWithoutJob: ReadonlyMap<string, number>;
	pausedRepos: ReadonlySet<string>;
}

/**
 * The queued jobs no runner was started for yet, in queue order: the jobs
 * that wait for the Mac. A runner takes any job of its repo, so each repo's
 * runners without a job account for its oldest jobs. Jobs of paused repos
 * are left out.
 */
export function unclaimedJobs<Job extends WaitingJob>(
	state: QueueState<Job>,
): Job[] {
	const claimed = new Map<string, number>();
	return queueOrder(state.queued, state.pausedRepos).filter((job) => {
		const taken = claimed.get(job.repo) ?? 0;
		if (taken >= (state.runnersWithoutJob.get(job.repo) ?? 0)) return true;
		claimed.set(job.repo, taken + 1);
		return false;
	});
}

/**
 * The load for the capacity rule. A queued job whose runner has not taken it
 * yet counts once, as running. The waiting jobs of paused repos do not count,
 * so a paused repo cannot keep the Mac offline for the others.
 */
export function jobLoad(state: QueueState): JobLoad {
	return { running: state.running, waiting: unclaimedJobs(state).length };
}

/**
 * The waiting jobs to start a runner for now, in queue order, as many as
 * slots are free. The caller checks the app status first: nothing starts
 * while the app is quitting or paused, or Docker is down.
 */
export function jobsToStart<Job extends WaitingJob>(
	state: QueueState<Job>,
	settings: CapacitySettings,
): Job[] {
	const started: Job[] = [];
	for (const job of unclaimedJobs(state)) {
		if (!hasFreeSlot(state.running + started.length, settings)) break;
		started.push(job);
	}
	return started;
}
