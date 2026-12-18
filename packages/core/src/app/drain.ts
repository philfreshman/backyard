import type { Clock } from "../adapters/clock/clock.ts";
import type { GitHub, RepoName } from "../adapters/github/github.ts";
import { messageOf } from "../rules/errors.ts";

/**
 * How long draining may take at most, so a GitHub that does not answer
 * cannot hold the quit: with the 10 s a gate gets to stop, within the 60 s
 * the app gives a quit. GitHub finishes cancelling a run only once its job
 * on the Mac has stopped, up to 17 s after the cancel for a `sleep` (#37).
 */
const DRAIN_LIMIT_MS = 45_000;

/** How often a cancelled run is asked whether GitHub has finished cancelling it. */
const CANCEL_CHECK_MS = 1_000;

/** A workflow run with jobs that wait for the Mac. */
interface WaitingRun<Job> {
	repo: RepoName;
	runId: number;
	/** The run's page on GitHub. */
	url: string;
	jobs: readonly Job[];
}

/** What draining the waiting runs needs. */
interface DrainContext<Job> {
	github: GitHub;
	clock: Clock;
	/** Records the jobs of a run that was cancelled. */
	record: (jobs: readonly Job[]) => void;
	reportError: (message: string) => void;
}

/** How far the drain of a run has come. */
type Stage = "cancelling" | "waiting" | "re-running" | "done";

/**
 * Finds the runs with jobs that wait for the Mac, then cancels each and
 * re-runs it once GitHub has finished cancelling it: GitHub re-runs only a
 * run that has completed. The jobs of a cancelled run are recorded. Ends
 * after `DRAIN_LIMIT_MS` at the latest, finding the runs included, and then
 * reports each run it did not finish, with what I have to do about it.
 */
export async function drainRuns<Job>(
	findRuns: () => Promise<readonly WaitingRun<Job>[]>,
	context: DrainContext<Job>,
): Promise<void> {
	const timeUp = new AbortController();
	const allDone = new AbortController();
	let found = false;
	const stages = new Map<WaitingRun<Job>, Stage>();
	const drains = findRuns().then((runs) => {
		found = true;
		if (timeUp.signal.aborted) return;
		return Promise.all(
			runs.map((run) =>
				drainRun(run, context, {
					signal: timeUp.signal,
					reach: (stage) => stages.set(run, stage),
				}),
			),
		);
	});
	await Promise.race([
		drains.finally(() => allDone.abort()),
		context.clock.sleep(DRAIN_LIMIT_MS, allDone.signal),
	]);
	if (allDone.signal.aborted) return;
	timeUp.abort();
	if (!found) {
		context.reportError(
			`GitHub did not list the jobs waiting for the Mac within ${DRAIN_LIMIT_MS / 1000} s, so none were sent to GitHub; they wait for the Mac until the app is back`,
		);
	}
	for (const [run, stage] of stages) {
		if (stage !== "done") context.reportError(leftUndone(run.url, stage));
	}
}

/** Where a run's drain reports how far it has come, and hears that time is up. */
interface Progress {
	signal: AbortSignal;
	reach: (stage: Stage) => void;
}

async function drainRun<Job>(
	run: WaitingRun<Job>,
	{ github, clock, record, reportError }: DrainContext<Job>,
	{ signal, reach }: Progress,
): Promise<void> {
	// Once time is up, the run has been reported as left undone.
	const report = (message: string) => {
		if (!signal.aborted) reportError(message);
	};
	reach("cancelling");
	try {
		await github.cancelRun(run.repo, run.runId);
	} catch (error) {
		report(
			`The run ${run.url} could not be cancelled, so its jobs still wait for the Mac: ${messageOf(error)}`,
		);
		reach("done");
		return;
	}
	if (signal.aborted) return;
	record(run.jobs);
	reach("waiting");
	while (!(await isCompleted(github, run))) {
		await clock.sleep(CANCEL_CHECK_MS, signal);
		if (signal.aborted) return;
	}
	reach("re-running");
	await github
		.rerunRun(run.repo, run.runId)
		.catch((error: unknown) =>
			report(
				`The run ${run.url} was cancelled but could not be re-run; re-run it on GitHub: ${messageOf(error)}`,
			),
		);
	reach("done");
}

/** Whether GitHub shows the run completed; an error counts as not yet. */
async function isCompleted(
	github: GitHub,
	run: WaitingRun<unknown>,
): Promise<boolean> {
	const found = await github.getRun(run.repo, run.runId).catch(() => undefined);
	return found?.status === "completed";
}

/** What a run whose drain did not end within the limit still needs. */
function leftUndone(url: string, stage: Stage): string {
	const limit = `${DRAIN_LIMIT_MS / 1000} s`;
	switch (stage) {
		case "waiting":
			return `GitHub had not finished cancelling the run ${url} within ${limit}, so it was not re-run; re-run it on GitHub`;
		case "re-running":
			// The request is out, so GitHub may have started the run again.
			return `GitHub was asked to re-run the cancelled run ${url} but did not answer within ${limit}; check on GitHub that it started again, and re-run it there if not`;
		default:
			return `The run ${url} was not cancelled within ${limit}, so its jobs may still wait for the Mac`;
	}
}
