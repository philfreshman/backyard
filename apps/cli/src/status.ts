import type { JobList, Status } from "@backyard/core";

type Job = JobList["waiting"][number];

/**
 * What `backyard status` prints: core, Docker, capacity, a runner update the
 * gates need, repos and jobs.
 */
export function formatStatus(
	status: Status,
	jobs: JobList,
	now = new Date(),
): string {
	const sections = [
		[
			`Backyard: ${describeCore(status)}`,
			`Docker: ${status.dockerReady ? "ready" : "not ready"}`,
			`Jobs: ${status.load.running} running, ${status.load.waiting} waiting (${describeCapacity(status.settings.capacity)})`,
			...(status.runnerUpdate
				? [`Runner: ${describeRunnerUpdate(status.runnerUpdate, now)}`]
				: []),
		],
		list("Repos", status.repos.map(describeRepo)),
		list(
			"Running",
			jobs.running.map(
				(runner) =>
					`${runner.repo}  ${runner.job ? describeJob(runner.job) : "starting its runner"}`,
			),
		),
		list(
			"Waiting",
			jobs.waiting.map((job) => `${job.repo}  ${describeJob(job)}`),
		),
	];
	return sections.map((lines) => `${lines.join("\n")}\n`).join("\n");
}

function describeCore(status: Status): string {
	if (status.state === "failed") {
		return `failed: ${status.error ?? "no reason given"}`;
	}
	if (status.state === "running" && status.paused) return "paused";
	return status.state;
}

const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * The runner update the gates need, by when, and what to do: Backyard pins
 * the runner, so only a newer build of it updates the gates.
 */
function describeRunnerUpdate(
	update: NonNullable<Status["runnerUpdate"]>,
	now: Date,
): string {
	// A date in the Mac's time zone, as 2026-12-20.
	const day = update.deadline.toLocaleDateString("en-CA");
	const daysLeft = Math.ceil(
		(update.deadline.getTime() - now.getTime()) / DAY_MS,
	);
	const when =
		daysLeft > 0
			? `must run it by ${day} (${daysLeft} ${daysLeft === 1 ? "day" : "days"} left)`
			: `had to run it by ${day}, so they may no longer work`;
	return `${update.latest} is out; the gates run ${update.pinned} and ${when}. Move the job image to it (JOB_IMAGE in docker.ts), then run bun run app:install.`;
}

function describeCapacity(capacity: Status["settings"]["capacity"]): string {
	const parallel = `at most ${capacity.maxParallelJobs} at once`;
	return capacity.whenFull === "offline"
		? `${parallel}; when full, gates go offline`
		: `${parallel} and ${capacity.maxTotalJobs} with the waiting ones`;
}

function describeRepo(repo: Status["repos"][number]): string {
	const notes = [`gate ${repo.gate}`];
	if (repo.paused) notes.push("paused");
	if (repo.dockerAccess) notes.push("Docker access");
	return `${repo.name}  ${notes.join(", ")}`;
}

function describeJob(job: Job): string {
	const workflow = job.workflowName ? `${job.workflowName} / ` : "";
	const branch = job.headBranch ? ` (${job.headBranch})` : "";
	return `${workflow}${job.name}${branch}`;
}

/** A titled list, or `none` under the title when it is empty. */
function list(title: string, lines: string[]): string[] {
	return [
		`${title}:`,
		...(lines.length > 0 ? lines : ["none"]).map((line) => `  ${line}`),
	];
}
