/** Whether another job container may start now without going over the limit. */
export function hasFreeSlot(
	runningJobs: number,
	maxParallelJobs: number,
): boolean {
	return runningJobs < maxParallelJobs;
}
