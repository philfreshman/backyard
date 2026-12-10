import type { JobList, Status } from "@backyard/core";

type Job = JobList["waiting"][number];

/** What `backyard status` prints: core, Docker, capacity, repos and jobs. */
export function formatStatus(status: Status, jobs: JobList): string {
	const sections = [
		[
			`Backyard: ${describeCore(status)}`,
			`Docker: ${status.dockerReady ? "ready" : "not ready"}`,
			`Jobs: ${status.load.running} running, ${status.load.waiting} waiting (${describeCapacity(status.settings.capacity)})`,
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
