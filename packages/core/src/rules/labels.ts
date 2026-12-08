/**
 * Whether a runner with `runnerLabels` can take a job that asks for
 * `jobLabels` (its `runs-on`): every label of the job is one of the runner's.
 * GitHub compares labels without case, so `Backyard` matches `backyard`. A
 * workflow can name any label, a fork pull request's too, so the app must
 * check the trust of every job a Backyard runner can take, not only of jobs
 * on exactly `backyard`.
 */
export function runnerCanTake(
	jobLabels: readonly string[],
	runnerLabels: readonly string[],
): boolean {
	const offered = new Set(runnerLabels.map(lowerCase));
	return (
		jobLabels.length > 0 &&
		jobLabels.every((label) => offered.has(lowerCase(label)))
	);
}

function lowerCase(label: string): string {
	return label.toLowerCase();
}
