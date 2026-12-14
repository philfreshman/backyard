// Core's jobs as the window tests set them: all of me/app's CI, on
// 2026-12-11, when the tests' clock says 10:02:41.
import type { CoreState } from "../src/renderer/src/fake-api.ts";

type JobList = NonNullable<CoreState["jobs"]>;
type RunningJob = JobList["running"][number];
type Step = RunningJob["steps"][number];
type Finished = NonNullable<CoreState["history"]>["entries"][number];

/** The time the tests' clock stands at. */
export const NOW = at("10:02:41");

/** 10:02:41 on the tests' day, as a `Date`. */
function at(time: string): Date {
	return new Date(`2026-12-11T${time}Z`);
}

/** A job of me/app's CI, queued on GitHub at 10:00. */
export function job(id: number, name: string) {
	return {
		id,
		repo: "me/app",
		queuedAt: at("10:00:00"),
		name,
		runId: 100 + id,
		workflowName: "CI",
		headBranch: "feat/invoices",
		event: "push",
		headRepository: "me/app",
		runUrl: `https://github.com/me/app/actions/runs/${100 + id}`,
	};
}

/** Job container `backyard-me-app-<id>`, started at `since`, with its job once it took one. */
export function running(
	id: number,
	since: string,
	{ name, steps = [] }: { name?: string; steps?: Step[] } = {},
): RunningJob {
	return {
		container: `backyard-me-app-${id}`,
		repo: "me/app",
		since: at(since),
		...(name !== undefined && { job: job(id, name) }),
		steps,
	};
}

/** The jobs core lists: these waiting, none running. */
export function onlyWaiting(...jobs: ReturnType<typeof job>[]): JobList {
	return { running: [], waiting: jobs };
}

/** The jobs core lists: these running, none waiting. */
export function onlyRunning(...jobs: RunningJob[]): JobList {
	return { running: jobs, waiting: [] };
}

/** A step that ended, from `started` to `completed`. */
export function completedStep(
	number: number,
	name: string,
	started: string,
	completed: string,
	conclusion = "success",
): Step {
	return {
		number,
		name,
		status: "completed",
		conclusion,
		startedAt: at(started),
		completedAt: at(completed),
	};
}

/** The step that runs now, since `started`. */
export function runningStep(
	number: number,
	name: string,
	started: string,
): Step {
	return {
		number,
		name,
		status: "in_progress",
		conclusion: null,
		startedAt: at(started),
		completedAt: null,
	};
}

/** A step that has not started yet. */
export function queuedStep(number: number, name: string): Step {
	return {
		number,
		name,
		status: "queued",
		conclusion: null,
		startedAt: null,
		completedAt: null,
	};
}

/** Job `id` of me/app's CI as the history holds it: ended on the Mac with `result`. */
export function finished(
	id: number,
	name: string,
	result: Finished["result"],
	durationMs: number,
): Finished {
	return {
		id,
		repo: "me/app",
		workflow: "CI",
		job: name,
		branch: "feat/invoices",
		jobId: id,
		runUrl: `https://github.com/me/app/actions/runs/${100 + id}`,
		place: "mac",
		result,
		finishedAt: NOW,
		waitedMs: 60_000,
		durationMs,
	};
}

/**
 * A job's log as core copies it from the runner: each line after the time
 * the runner wrote it, the first after a byte order mark.
 */
export function logOf(lines: string[]): string {
	const text = lines
		.map((line) => `2026-12-11T10:00:05.1234567Z ${line}\n`)
		.join("");
	return `\uFEFF${text}`;
}

/** `line 1`, `line 2` and so on up to `line <count>`. */
export function numberedLines(count: number): string[] {
	return Array.from({ length: count }, (_, index) => `line ${index + 1}`);
}
