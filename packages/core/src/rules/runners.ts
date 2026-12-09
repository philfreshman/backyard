/** A one-time runner the app started that has not taken a job yet. */
export interface IdleRunner {
	startedAt: Date;
}

/**
 * The idle runners of one repo to stop: those beyond its queued jobs, oldest
 * first, once they are older than `graceMs`. A runner whose job went away
 * (cancelled, or taken by another runner of the repo) waits for good, so it
 * is stopped. The grace period covers the moment a job just handed to a
 * runner leaves GitHub's `queued` list before the runner shows it.
 */
export function extraRunners<Runner extends IdleRunner>(
	idle: readonly Runner[],
	queuedJobs: number,
	now: Date,
	graceMs: number,
): Runner[] {
	const extra = idle.length - queuedJobs;
	if (extra <= 0) return [];
	return idle
		.filter((runner) => now.getTime() - runner.startedAt.getTime() >= graceMs)
		.toSorted((a, b) => a.startedAt.getTime() - b.startedAt.getTime())
		.slice(0, extra);
}
