/** What the trust check reads of a workflow run. */
export interface RunOrigin {
	/** The event that started the run, such as `push` or `pull_request`. */
	event: string;
	/** `owner/name` of the repo the run's code comes from; `null` when unknown. */
	headRepository: string | null;
}

/**
 * Whether a run of `repo` may run on the Mac: a push, or a pull request from
 * a branch of the repo itself. The same rule as `pick-runner`'s, checked again
 * by the app because a fork's pull request can name `backyard` in its own
 * workflow file and never call `pick-runner`. Every other event is refused,
 * so a new event type fails closed. GitHub's repo names ignore case.
 */
export function isTrustedRun(run: RunOrigin, repo: string): boolean {
	if (run.event === "push") return true;
	return (
		run.event === "pull_request" &&
		run.headRepository !== null &&
		run.headRepository.toLowerCase() === repo.toLowerCase()
	);
}
