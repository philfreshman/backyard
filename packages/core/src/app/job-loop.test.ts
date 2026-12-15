import { describe, expect, test } from "vite-plus/test";
import { FakeClock } from "../adapters/clock/fake.ts";
import {
	ContainerEngineError,
	type JobSpec,
} from "../adapters/docker/engine.ts";
import { FakeContainerEngine } from "../adapters/docker/fake.ts";
import { FakeGates } from "../adapters/gates/fake.ts";
import { GateError } from "../adapters/gates/gates.ts";
import { FakeGitHub } from "../adapters/github/fake.ts";
import { type BackyardJob, GitHubError } from "../adapters/github/github.ts";
import { FakeKeepAwake } from "../adapters/keep-awake/fake.ts";
import { FakeJobFolders, FakeJobLogs } from "../adapters/storage/fake.ts";
import { SqliteHistory } from "../adapters/storage/history.ts";
import type { RepoList } from "../adapters/storage/repo-list.ts";
import { type Settings, settingsSchema } from "../rules/settings.ts";
import { JobLoop, type LoopEvent } from "./job-loop.ts";

type Repo = RepoList["repos"][number];

const JOB_RECORD = "22222222-2222-2222-2222-222222222222";
/** The line of the runner's trace that names the job's page. */
const JOB_ID_LINE = `[2026-12-01 10:00:05Z INFO JobDispatcher] Job ID ${JOB_RECORD}`;

function repo(name: string, change: Partial<Repo> = {}): Repo {
	return { name, paused: false, dockerAccess: false, ...change };
}

/** A job of a push to `repo`, queued at `queuedAt`. */
function job(
	id: number,
	repoName = "me/app",
	change: Partial<BackyardJob> = {},
): BackyardJob {
	return {
		id,
		repo: repoName,
		queuedAt: new Date("2026-12-01T09:59:00Z"),
		name: `test ${id}`,
		runId: 100 + id,
		workflowName: "CI",
		headBranch: "main",
		event: "push",
		headRepository: repoName,
		runUrl: `https://github.com/${repoName}/actions/runs/${100 + id}`,
		...change,
	};
}

/** Waits until `check` holds, for at most two seconds of real time. */
async function until(check: () => boolean): Promise<void> {
	const deadline = Date.now() + 2_000;
	while (!check()) {
		if (Date.now() > deadline) throw new Error("Timed out");
		await new Promise((resolve) => setTimeout(resolve, 2));
	}
}

interface Setup {
	repos?: Repo[];
	settings?: Partial<Settings["capacity"]>;
	engine?: FakeContainerEngine;
	github?: FakeGitHub;
	jobFolders?: FakeJobFolders;
	jobLogs?: FakeJobLogs;
	clock?: FakeClock;
	app?: Partial<Settings["app"]>;
}

async function setup(options: Setup = {}) {
	const github = options.github ?? new FakeGitHub();
	const engine = options.engine ?? new FakeContainerEngine();
	const gates = new FakeGates();
	await gates.install("2.330.0");
	const history = new SqliteHistory(":memory:");
	const jobLogs = options.jobLogs ?? new FakeJobLogs();
	const jobFolders = options.jobFolders ?? new FakeJobFolders();
	const clock = options.clock ?? new FakeClock();
	const keepAwake = new FakeKeepAwake();
	const events: LoopEvent[] = [];
	const settings = settingsSchema.parse({
		capacity: options.settings ?? {},
		app: options.app ?? {},
	});
	const loop = new JobLoop(
		{ github, engine, gates, history, jobLogs, jobFolders, clock, keepAwake },
		{ settings, repos: options.repos ?? [repo("me/app")] },
		(event) => events.push(event),
	);
	return {
		github,
		engine,
		gates,
		history,
		jobLogs,
		jobFolders,
		clock,
		keepAwake,
		events,
		loop,
		/** The names of the job containers, oldest first. */
		containers: () => [...engine.jobs.keys()],
	};
}

describe("JobLoop", () => {
	test("runs one job end to end: runner, container, log, history row", async () => {
		const {
			github,
			engine,
			history,
			jobFolders,
			clock,
			events,
			loop,
			containers,
		} = await setup();
		github.queueJob(job(1));

		await loop.round();

		expect(containers()).toHaveLength(1);
		const name = containers()[0] as string;
		expect(engine.jobs.get(name)?.spec).toEqual({
			name,
			repo: "me/app",
			runnerId: 1,
			encodedJitConfig: "jit-config-1",
			diagFolder: `/data/job-folders/${name}`,
			dockerAccess: false,
		});
		expect(events).toContainEqual({
			type: "container-started",
			name,
			repo: "me/app",
		});

		clock.advance(5_000);
		github.startJob(1, name, clock.now());
		engine.print(name, JOB_ID_LINE);
		await loop.round();
		clock.advance(60_000);
		github.finishJob(1, "success", clock.now());
		engine.exit(name, 0);

		await until(() => history.list().total === 1);
		expect(history.list().entries[0]).toMatchObject({
			repo: "me/app",
			workflow: "CI",
			job: "test 1",
			branch: "main",
			jobId: 1,
			runUrl: "https://github.com/me/app/actions/runs/101",
			place: "mac",
			result: "passed",
			finishedAt: new Date("2026-12-01T10:01:05Z"),
			waitedMs: 5_000,
			durationMs: 60_000,
			logPath: `/data/logs/${name}.log`,
		});
		expect(jobFolders.copies.get(name)).toEqual({
			logFile: `/data/logs/${name}.log`,
			record: JOB_RECORD,
			finished: true,
		});
		expect(containers()).toEqual([]);
		expect(jobFolders.folders).toEqual(new Set());
		expect(github.runners.size).toBe(0);
		expect(events).toContainEqual(
			expect.objectContaining({ type: "job-finished" }),
		);
	});

	test("waits for GitHub to show the job completed after its container ended", async () => {
		const { github, engine, history, clock, loop, containers } = await setup();
		github.queueJob(job(1));
		await loop.round();
		const [name = ""] = containers();
		github.startJob(1, name);
		await loop.round();

		engine.exit(name, 0);
		await until(() => clock.sleeping === 1);
		github.finishJob(1, "cancelled");
		clock.advance(2_000);

		await until(() => history.list().total === 1);
		expect(history.list().entries[0]?.result).toBe("cancelled");
	});

	test("frees a job's slot when its container ends, while GitHub's answer about the job is still awaited", async () => {
		const { github, engine, clock, loop, containers } = await setup({
			settings: { maxParallelJobs: 1 },
		});
		github.queueJob(job(1));
		github.queueJob(job(2));
		await loop.round();
		const [first = ""] = containers();
		github.startJob(1, first);
		await loop.round();

		github.finishJob(1, "success");
		github.failNext("getJob", new GitHubError("Server error", 502));
		engine.exit(first, 0);
		await until(() => clock.sleeping === 1);
		await loop.round();

		expect(containers()).toHaveLength(1);
		expect(containers()).not.toContain(first);
	});

	test("reports a job whose result GitHub did not give, which then has no history row", async () => {
		const { github, engine, history, clock, events, loop, containers } =
			await setup();
		github.queueJob(job(1));
		await loop.round();
		const [name = ""] = containers();
		github.startJob(1, name);
		await loop.round();

		for (const _ of [1, 2, 3, 4, 5]) {
			github.failNext("getJob", new GitHubError("Server error", 502));
		}
		engine.exit(name, 0);
		for (const _ of [1, 2, 3, 4]) {
			await until(() => clock.sleeping === 1);
			clock.advance(2_000);
		}

		await until(() =>
			events.some(
				(event) =>
					event.type === "error" && event.message.includes("job 1 of me/app"),
			),
		);
		expect(history.list().total).toBe(0);
	});

	test("records a job that ended before a later poll could show its runner", async () => {
		const { github, engine, history, loop, containers } = await setup({
			clock: new TickingClock(),
		});
		github.queueJob(job(1));
		await loop.round();
		const [name = ""] = containers();

		github.startJob(1, name);
		github.finishJob(1, "success");
		engine.exit(name, 0);

		await until(() => history.list().total === 1);
		expect(history.list().entries[0]).toMatchObject({ jobId: 1 });
	});

	test("gives the jobs of a repo with Docker access their own Docker", async () => {
		const { github, engine, loop, containers } = await setup({
			repos: [repo("me/app", { dockerAccess: true })],
		});
		github.queueJob(job(1));

		await loop.round();

		expect(engine.jobs.get(containers()[0] ?? "")?.spec.dockerAccess).toBe(
			true,
		);
	});

	test("starts no job of a paused repo and keeps its gate offline", async () => {
		const { github, gates, loop, containers } = await setup({
			repos: [repo("me/app", { paused: true }), repo("me/site")],
		});
		github.queueJob(job(1));

		await loop.round();

		expect(containers()).toEqual([]);
		expect(gates.running).toEqual(new Set(["me/site"]));
	});

	test("while Backyard is paused, starts no job and keeps every gate offline", async () => {
		const { github, gates, loop, containers } = await setup({
			repos: [repo("me/app"), repo("me/site")],
		});
		await loop.setPaused(true);
		github.queueJob(job(1));

		await loop.round();

		expect(containers()).toEqual([]);
		expect(gates.running).toEqual(new Set());
	});

	test("removing a repo stops its runners that have no job and lets a running job go on", async () => {
		const { github, engine, gates, loop, containers } = await setup({
			repos: [repo("me/app"), repo("me/site")],
		});
		github.queueJob(job(1, "me/site"));
		github.queueJob(job(2, "me/site"));
		await loop.round();
		const [busy = "", idle = ""] = containers();
		github.startJob(1, busy);
		await loop.round();

		await loop.removeRepo("me/site");

		expect(engine.calls).toContainEqual({ method: "stopJob", args: [idle] });
		expect(engine.calls).not.toContainEqual({
			method: "stopJob",
			args: [busy],
		});
		expect(gates.added).toEqual(new Set(["me/app"]));
	});

	test("a change of a repo's Docker access stops its runners that have no job, so its next job gets a runner with the new access", async () => {
		const { github, engine, loop, containers } = await setup({
			repos: [repo("me/app", { dockerAccess: true }), repo("me/site")],
		});
		github.queueJob(job(1));
		github.queueJob(job(2));
		github.queueJob(job(3, "me/site"));
		await loop.round();
		const [busy = "", idle = "", other = ""] = containers();
		github.startJob(1, busy);
		await loop.round();

		await loop.setRepos([repo("me/app"), repo("me/site")]);

		expect(engine.calls).toContainEqual({ method: "stopJob", args: [idle] });
		for (const kept of [busy, other]) {
			expect(engine.calls).not.toContainEqual({
				method: "stopJob",
				args: [kept],
			});
		}
		await loop.round();
		const [fresh] = containers().filter(
			(name) => ![busy, idle, other].includes(name),
		);
		expect(engine.jobs.get(fresh ?? "")?.spec.dockerAccess).toBe(false);
		expect(engine.jobs.get(busy)?.spec.dockerAccess).toBe(true);
	});

	test("starts no more containers than slots, and the next job once one ends", async () => {
		const { github, engine, history, loop, containers } = await setup({
			settings: { maxParallelJobs: 2 },
		});
		for (const id of [1, 2, 3]) github.queueJob(job(id));

		await loop.round();
		expect(containers()).toHaveLength(2);
		const [first = "", second = ""] = containers();
		github.startJob(1, first);
		github.startJob(2, second);
		await loop.round();
		expect(containers()).toHaveLength(2);

		github.finishJob(1, "success");
		engine.exit(first, 0);
		await until(() => history.list().total === 1);
		await loop.round();

		expect(containers()).toHaveLength(2);
		expect(containers()).not.toContain(first);
	});

	test("keeps the Mac awake while a job runs, and lets it sleep once the job has ended", async () => {
		const { github, engine, history, keepAwake, loop, containers } =
			await setup();
		await loop.round();
		expect(keepAwake.held).toBe(false);

		github.queueJob(job(1));
		await loop.round();
		const [name = ""] = containers();
		github.startJob(1, name);
		await loop.round();
		expect(keepAwake.held).toBe(true);

		github.finishJob(1, "success");
		engine.exit(name, 0);
		await until(() => history.list().total === 1);
		expect(keepAwake.held).toBe(false);
	});

	test("keeps the Mac awake while a job waits for it, and lets it sleep at once when keep awake is turned off", async () => {
		const engine = new FakeContainerEngine();
		engine.goAway();
		const { github, keepAwake, loop } = await setup({ engine });
		github.queueJob(job(1));
		await loop.round();
		expect(keepAwake.held).toBe(true);

		await loop.setSettings(settingsSchema.parse({ app: { keepAwake: false } }));

		expect(keepAwake.held).toBe(false);
	});

	test("in Offline mode, takes the gates offline once every slot is busy", async () => {
		const { github, engine, gates, history, loop, containers } = await setup({
			repos: [repo("me/app"), repo("me/site")],
			settings: { maxParallelJobs: 2, whenFull: "offline" },
		});
		await loop.round();
		expect(gates.running).toEqual(new Set(["me/app", "me/site"]));

		github.queueJob(job(1));
		github.queueJob(job(2, "me/site"));
		await loop.round();
		expect(containers()).toHaveLength(2);
		expect(gates.running).toEqual(new Set());

		const [first = ""] = containers();
		github.startJob(1, first);
		github.finishJob(1, "success");
		engine.exit(first, 0);
		await until(() => history.list().total === 1);
		await loop.round();
		expect(gates.running).toEqual(new Set(["me/app", "me/site"]));
	});

	test("in Queue mode, keeps the gates online until running and waiting jobs reach the total", async () => {
		const { github, gates, loop, containers } = await setup({
			settings: { maxParallelJobs: 1, whenFull: "queue", maxTotalJobs: 3 },
		});
		github.queueJob(job(1));
		github.queueJob(job(2));

		await loop.round();
		expect(containers()).toHaveLength(1);
		expect(gates.running).toEqual(new Set(["me/app"]));

		github.queueJob(job(3));
		await loop.round();
		expect(containers()).toHaveLength(1);
		expect(gates.running).toEqual(new Set());
	});

	test("takes the gates offline while Docker is away, and finishes the job once it is back", async () => {
		const { github, engine, gates, history, events, loop, containers } =
			await setup({ settings: { maxParallelJobs: 1 } });
		github.queueJob(job(1));
		await loop.round();
		const [name = ""] = containers();
		github.startJob(1, name);
		engine.print(name, JOB_ID_LINE);
		github.queueJob(job(2));
		await loop.round();

		engine.goAway();
		await loop.round();
		expect(events).toContainEqual({ type: "docker", ready: false });
		expect(gates.running).toEqual(new Set());

		// Docker stopped the container; GitHub ends the job without its runner.
		engine.exit(name, 137);
		github.finishJob(1, "failure");
		engine.comeBack();
		await loop.round();

		expect(events.filter(({ type }) => type === "docker")).toEqual([
			{ type: "docker", ready: true },
			{ type: "docker", ready: false },
			{ type: "docker", ready: true },
		]);
		expect(
			engine.calls.filter(({ method }) => method === "prepare"),
		).toHaveLength(2);
		await until(() => history.list().total === 1);
		expect(history.list().entries[0]).toMatchObject({
			jobId: 1,
			result: "failed",
		});
		expect(engine.jobs.has(name)).toBe(false);
		await loop.round();
		expect(containers()).toHaveLength(1);
	});

	test("starts no job and keeps the gates offline while Docker does not answer", async () => {
		const engine = new FakeContainerEngine();
		engine.goAway();
		const { github, gates, loop, containers } = await setup({ engine });
		github.queueJob(job(1));

		await loop.round();

		expect(containers()).toEqual([]);
		expect(gates.running).toEqual(new Set());
		expect(engine.calls.map(({ method }) => method)).toEqual([]);
	});

	test("after a restart, removes the leftovers first, adopts the running container and starts the waiting jobs", async () => {
		const engine = new FakeContainerEngine();
		const github = new FakeGitHub();
		const jobFolders = new FakeJobFolders();
		const { runnerId, encodedJitConfig } = await github.createJitRunner(
			"me/app",
			"backyard-earlier",
		);
		for (const name of ["backyard-earlier", "backyard-ended"]) {
			await engine.startJob({
				name,
				repo: "me/app",
				runnerId,
				encodedJitConfig,
				diagFolder: `/data/job-folders/${name}`,
				dockerAccess: false,
			});
			await jobFolders.create(name);
		}
		engine.exit("backyard-ended", 0);
		engine.print("backyard-earlier", JOB_ID_LINE);
		github.queueJob(job(1));
		github.startJob(1, "backyard-earlier");
		github.queueJob(job(2));
		engine.calls.length = 0;

		const { history, loop, containers } = await setup({
			engine,
			github,
			jobFolders,
		});
		await loop.round();

		const order = engine.calls
			.map(({ method }) => method)
			.filter((method) =>
				["removeLeftovers", "listJobs", "prepare", "startJob"].includes(method),
			);
		expect(order).toEqual([
			"removeLeftovers",
			"listJobs",
			"prepare",
			"startJob",
		]);
		expect(jobFolders.folders.has("backyard-ended")).toBe(false);
		expect(containers()).toHaveLength(2);
		expect(containers()[0]).toBe("backyard-earlier");

		github.finishJob(1, "success");
		engine.exit("backyard-earlier", 0);
		await until(() => history.list().total === 1);
		expect(history.list().entries[0]).toMatchObject({
			jobId: 1,
			result: "passed",
			logPath: "/data/logs/backyard-earlier.log",
		});
		expect(jobFolders.copies.get("backyard-earlier")?.record).toBe(JOB_RECORD);
	});

	test("cancels an untrusted run once, records it, and starts no runner in its repo", async () => {
		const github = new SlowCancelGitHub();
		const { history, events, loop, containers } = await setup({ github });
		github.queueJob(job(1));
		github.queueJob(
			job(2, "me/app", {
				event: "pull_request",
				headRepository: "stranger/app",
			}),
		);

		await loop.round();
		await loop.round();

		const methods = github.calls.map(({ method }) => method);
		expect(methods).not.toContain("createJitRunner");
		expect(github.calls.filter(({ method }) => method === "cancelRun")).toEqual(
			[{ method: "cancelRun", args: ["me/app", 102] }],
		);
		expect(history.list().entries).toEqual([
			expect.objectContaining({
				jobId: 2,
				place: "github",
				githubReason: "fork-pr",
				result: "cancelled",
			}),
		]);
		expect(events).toContainEqual(
			expect.objectContaining({ type: "job-finished" }),
		);

		// The cancelled run leaves the queue: the trusted job starts.
		await github.cancelNow(102);
		await loop.round();
		expect(containers()).toHaveLength(1);
	});

	test("stops a runner without a job at once when an untrusted job waits in its repo", async () => {
		const github = new SlowCancelGitHub();
		const { engine, loop, containers } = await setup({ github });
		github.queueJob(job(1));
		await loop.round();
		const [name = ""] = containers();

		github.queueJob(job(2, "me/app", { event: "pull_request_target" }));
		await loop.round();

		expect(engine.calls).toContainEqual({ method: "stopJob", args: [name] });
	});

	test("stops a runner that took an untrusted job between two polls, and cancels its run", async () => {
		const { github, engine, events, loop, containers } = await setup();
		github.queueJob(job(1));
		await loop.round();
		const [name = ""] = containers();

		github.queueJob(
			job(2, "me/app", {
				event: "pull_request",
				headRepository: "stranger/app",
			}),
		);
		github.startJob(2, name);
		await loop.round();

		expect(engine.calls).toContainEqual({ method: "stopJob", args: [name] });
		expect(github.calls).toContainEqual({
			method: "cancelRun",
			args: ["me/app", 102],
		});
		expect(events).toContainEqual(
			expect.objectContaining({
				type: "error",
				message: expect.stringContaining(`${name} took the untrusted job 2`),
			}),
		);
	});

	test("stops a runner still starting in a repo where an untrusted job waits, once its container runs", async () => {
		const github = new HeldGitHub();
		const { engine, loop } = await setup({ github });
		github.queueJob(job(1));
		await loop.round();
		await until(() => github.holding);

		github.queueJob(job(2, "me/app", { event: "workflow_dispatch" }));
		await loop.round();
		github.release();

		const methods = () => engine.calls.map(({ method }) => method);
		await until(() => methods().includes("stopJob"));
		expect(methods().indexOf("startJob")).toBeLessThan(
			methods().indexOf("stopJob"),
		);
	});

	test("cancels a re-run of an untrusted run it cancelled before", async () => {
		const { github, loop } = await setup();
		const untrusted = { event: "schedule" };
		github.queueJob(job(2, "me/app", untrusted));
		await loop.round();

		// A re-run keeps the run's id and gives its jobs new ids.
		github.queueJob(job(3, "me/app", { ...untrusted, runId: 102 }));
		await loop.round();

		expect(github.calls.filter(({ method }) => method === "cancelRun")).toEqual(
			[
				{ method: "cancelRun", args: ["me/app", 102] },
				{ method: "cancelRun", args: ["me/app", 102] },
			],
		);
	});

	test("stops a runner without a job once its grace has passed", async () => {
		const { github, engine, history, clock, loop, containers } = await setup();
		github.queueJob(job(1));
		await loop.round();
		const [name = ""] = containers();
		// The job goes away before the runner takes it.
		await github.cancelRun("me/app", 101);

		clock.advance(30_000);
		await loop.round();
		expect(engine.jobs.get(name)?.exitCode).toBeUndefined();

		clock.advance(30_000);
		await loop.round();
		await until(() => containers().length === 0);
		await until(() => github.runners.size === 0);
		expect(history.list().total).toBe(0);
	});

	test("cleans up when a container cannot start, and tries again next round", async () => {
		const { github, engine, jobFolders, events, loop, containers } =
			await setup();
		engine.failNext("startJob", new ContainerEngineError("No image", 500));
		github.queueJob(job(1));

		await loop.round();

		await until(() => github.runners.size === 0);
		expect(jobFolders.folders).toEqual(new Set());
		expect(events).toContainEqual({
			type: "error",
			message: "A runner for me/app could not start: No image",
		});
		await loop.round();
		expect(containers()).toHaveLength(1);
	});

	test("stops a job whose folder grows over the limit", async () => {
		const { github, engine, jobFolders, clock, loop, containers } =
			await setup();
		github.queueJob(job(1));
		await loop.round();
		const [name = ""] = containers();
		github.startJob(1, name);
		jobFolders.sizes.set(name, 2 * 1024 * 1024 * 1024);

		clock.advance(10_000);
		await loop.round();

		expect(engine.calls).toContainEqual({ method: "stopJob", args: [name] });
	});

	test("removes a container again in a later round when its removal failed", async () => {
		const { github, engine, history, loop, containers } = await setup();
		github.queueJob(job(1));
		await loop.round();
		const [name = ""] = containers();
		github.startJob(1, name);
		github.finishJob(1, "success");
		engine.failNext("removeJob", new ContainerEngineError("Busy", 500));
		engine.exit(name, 0);
		await until(() => history.list().total === 1);
		expect(containers()).toEqual([name]);

		await loop.round();

		expect(containers()).toEqual([]);
	});

	test("reports a failing poll once, and keeps the time GitHub asks to wait", async () => {
		const { github, events, loop } = await setup();
		const retryAt = new Date("2026-12-01T10:05:00Z");
		for (const _ of [1, 2]) {
			github.failNext("poll", new GitHubError("Rate limited", 403, retryAt));
		}

		await loop.round();
		await loop.round();

		expect(events.filter(({ type }) => type === "error")).toEqual([
			{
				type: "error",
				message: "The jobs of me/app could not be read: Rate limited",
			},
		]);
		expect(loop.retryAt).toEqual(retryAt);
		await loop.round();
		expect(loop.retryAt).toBeUndefined();
	});

	test("tries a gate that failed to start again after a minute", async () => {
		const { gates, clock, events, loop } = await setup();
		gates.failNext("start", new GateError("No network"));

		await loop.round();
		expect(events).toContainEqual({
			type: "error",
			message: "The gate of me/app could not start: No network",
		});
		clock.advance(30_000);
		await loop.round();
		expect(gates.running).toEqual(new Set());

		clock.advance(30_000);
		await loop.round();
		expect(gates.running).toEqual(new Set(["me/app"]));
	});

	test("starts a gate that crashed again after a minute", async () => {
		const { gates, clock, loop } = await setup();
		await loop.round();

		gates.crash("me/app", "Runner.Listener exited with code 1");
		await loop.round();
		expect(gates.running).toEqual(new Set());

		clock.advance(60_000);
		await loop.round();
		expect(gates.running).toEqual(new Set(["me/app"]));
	});

	test("deletes the old job logs once an hour, and the history forgets them", async () => {
		const { history, jobLogs, clock, loop } = await setup();
		const old = history.add({
			repo: "me/app",
			workflow: "CI",
			job: "test",
			branch: "main",
			jobId: 9,
			runUrl: "https://github.com/me/app/actions/runs/9",
			place: "mac",
			result: "passed",
			finishedAt: new Date("2026-10-01T10:00:00Z"),
			waitedMs: 0,
			durationMs: 0,
			logPath: "/data/logs/backyard-old.log",
		});
		jobLogs.old = ["/data/logs/backyard-old.log"];

		await loop.round();

		expect(history.list().entries).toEqual([{ ...old, logPath: undefined }]);
		jobLogs.old = ["/data/logs/backyard-later.log"];
		clock.advance(59 * 60 * 1000);
		await loop.round();
		expect(jobLogs.old).toHaveLength(1);
		clock.advance(60 * 1000);
		await loop.round();
		expect(jobLogs.old).toHaveLength(0);
	});

	test("a stop during a runner's start lets the step end, then undoes the start", async () => {
		const github = new HeldGitHub();
		const { engine, gates, loop, containers } = await setup({ github });
		github.queueJob(job(1));
		await loop.round();
		await until(() => github.holding);

		const stopped = loop.stop();
		github.release();
		await stopped;

		expect(containers()).toEqual([]);
		expect(github.runners.size).toBe(0);
		expect(gates.running).toEqual(new Set());
		expect(engine.calls.map(({ method }) => method)).not.toContain("startJob");
	});

	test("a stop while the container starts lets it start, then removes it and its registration", async () => {
		const engine = new HeldEngine();
		const { github, loop, containers } = await setup({ engine });
		github.queueJob(job(1));
		await loop.round();
		await until(() => engine.holding);

		const stopped = loop.stop();
		engine.release();
		await stopped;

		expect(containers()).toEqual([]);
		expect(github.runners.size).toBe(0);
	});

	test("a stop while a log copy starts waits for it, then closes it", async () => {
		const jobLogs = new HeldJobLogs();
		const { github, jobFolders, loop, containers } = await setup({ jobLogs });
		github.queueJob(job(1));
		await loop.round();
		await until(() => jobLogs.holding);

		const stopped = loop.stop();
		jobLogs.release();
		await stopped;

		const [name = ""] = containers();
		expect(jobFolders.copies.get(name)?.finished).toBe(true);
	});

	test("a stop lets the Mac sleep again, though a job runs on in its container", async () => {
		const { github, keepAwake, loop, containers } = await setup();
		github.queueJob(job(1));
		await loop.round();
		github.startJob(1, containers()[0] ?? "");
		await loop.round();

		await loop.stop();

		expect(keepAwake.held).toBe(false);
	});

	test("a stop during a round lets the Mac sleep once the round has ended", async () => {
		const github = new HeldPollGitHub();
		const { keepAwake, loop, containers } = await setup({ github });
		github.queueJob(job(1));
		await loop.round();
		github.startJob(1, containers()[0] ?? "");
		github.holdNextPoll();
		const round = loop.round();
		await until(() => github.holding);

		const stopped = loop.stop();
		github.release();
		await Promise.all([round, stopped]);

		expect(keepAwake.held).toBe(false);
	});

	test("a stop leaves a running job's container for the next start", async () => {
		const { github, jobFolders, loop, containers } = await setup();
		github.queueJob(job(1));
		await loop.round();
		const [name = ""] = containers();
		github.startJob(1, name);

		await loop.stop();

		expect(containers()).toEqual([name]);
		expect(jobFolders.copies.get(name)?.finished).toBe(true);
	});
});

describe("JobLoop, jobs that went to GitHub instead of the Mac", () => {
	/** A row of a job `unit` of the workflow `CI` that ran on the Mac before. */
	const ranOnMacBefore = {
		repo: "me/app",
		workflow: "CI",
		job: "unit",
		branch: "main",
		jobId: 1,
		runUrl: "https://github.com/me/app/actions/runs/1",
		place: "mac" as const,
		result: "passed" as const,
		finishedAt: new Date("2026-11-30T10:00:00Z"),
		waitedMs: 14_000,
		durationMs: 60_000,
	};

	/** The job `unit` of a later run of `CI`. */
	function unit(id: number, change: Partial<BackyardJob> = {}): BackyardJob {
		return job(id, "me/app", { name: "unit", ...change });
	}

	/** The run of `unit(id)`, for another job of it. */
	function runOf(id: number) {
		return { runId: 100 + id, runUrl: unit(id).runUrl };
	}

	/** The rows of the jobs that ran on GitHub. */
	function onGitHub(history: SqliteHistory) {
		return history.list({ place: "github" }).entries;
	}

	test("records a job that went to GitHub while the Mac was full once it ends", async () => {
		const { github, history, clock, loop, containers } = await setup({
			settings: { maxParallelJobs: 1 },
		});
		history.add(ranOnMacBefore);
		github.queueJob(job(2));
		await loop.round();
		github.startJob(2, containers()[0] as string);
		await loop.round();

		github.startHostedJob(unit(3), clock.now());
		await loop.round();
		clock.advance(90_000);
		github.finishJob(3, "success", clock.now());
		await loop.round();

		expect(onGitHub(history)).toEqual([
			expect.objectContaining({
				repo: "me/app",
				workflow: "CI",
				job: "unit",
				jobId: 3,
				runUrl: "https://github.com/me/app/actions/runs/103",
				place: "github",
				githubReason: "mac-full",
				result: "passed",
				finishedAt: clock.now(),
				durationMs: 90_000,
			}),
		]);
	});

	test("counts a job seen while the gate comes back after the Mac was full as sent while the Mac was full", async () => {
		const { github, engine, gates, history, loop, containers } = await setup({
			settings: { maxParallelJobs: 1 },
		});
		history.add(ranOnMacBefore);
		github.queueJob(job(2));
		await loop.round();
		const [name = ""] = containers();
		github.startJob(2, name);
		await loop.round();

		gates.holdStarts = true;
		github.startHostedJob(unit(3));
		github.finishJob(2, "success");
		engine.exit(name, 0);
		await until(() => history.list({ place: "mac" }).total === 2);
		await loop.round();
		gates.comeOnline("me/app");
		github.finishJob(3, "success");
		await loop.round();

		expect(onGitHub(history)).toEqual([
			expect.objectContaining({ jobId: 3, githubReason: "mac-full" }),
		]);
	});

	test("counts a job seen before the gate first came online as sent while the Mac was offline", async () => {
		const { github, gates, history, loop } = await setup();
		history.add(ranOnMacBefore);
		gates.failNext("start", new GateError("The runner did not start"));
		await loop.round();

		github.startHostedJob(unit(3));
		await loop.round();
		github.finishJob(3, "success");
		await loop.round();

		expect(onGitHub(history)).toEqual([
			expect.objectContaining({ jobId: 3, githubReason: "mac-offline" }),
		]);
	});

	test("records a job that went to GitHub while Backyard was paused as sent while the Mac was offline", async () => {
		const { github, history, loop } = await setup();
		history.add(ranOnMacBefore);
		await loop.round();
		await loop.setPaused(true);

		github.startHostedJob(unit(3));
		await loop.round();
		github.finishJob(3, "failure");
		await loop.round();

		expect(onGitHub(history)).toEqual([
			expect.objectContaining({
				jobId: 3,
				githubReason: "mac-offline",
				result: "failed",
			}),
		]);
	});

	test("records a job that ends while its run goes on once, from the poll, without asking GitHub about it", async () => {
		const { github, history, loop } = await setup();
		history.add(ranOnMacBefore);
		await loop.setPaused(true);
		github.startHostedJob(unit(3));
		github.startHostedJob(unit(4, { name: "e2e", ...runOf(3) }));
		await loop.round();

		github.finishJob(3, "success");
		await loop.round();
		await loop.round();

		expect(onGitHub(history).map(({ jobId }) => jobId)).toEqual([3]);
		const asked = github.calls.filter(({ method }) => method === "getJob");
		expect(asked).toEqual([]);
	});

	test("records no job that had ended when the app first saw it, as after a restart", async () => {
		const { github, history, loop } = await setup();
		history.add(ranOnMacBefore);
		github.startHostedJob(unit(3));
		github.startHostedJob(unit(4, { name: "e2e", ...runOf(3) }));
		github.finishJob(3, "success");

		await loop.round();
		await loop.round();

		expect(onGitHub(history)).toEqual([]);
	});

	test("asks GitHub again in the next round when it did not say how a job ended", async () => {
		const { github, history, events, loop } = await setup();
		history.add(ranOnMacBefore);
		await loop.setPaused(true);
		github.startHostedJob(unit(3));
		await loop.round();

		github.finishJob(3, "success");
		github.failNext("getJob", new GitHubError("Server Error", 502));
		await loop.round();
		expect(onGitHub(history)).toEqual([]);
		await loop.round();

		expect(onGitHub(history)).toEqual([
			expect.objectContaining({ jobId: 3, result: "passed" }),
		]);
		expect(events).not.toContainEqual(
			expect.objectContaining({ type: "error" }),
		);
	});

	test("gives up on a job after five rounds without GitHub's answer, and reports it", async () => {
		const { github, history, events, loop } = await setup();
		history.add(ranOnMacBefore);
		await loop.setPaused(true);
		github.startHostedJob(unit(3));
		await loop.round();
		github.finishJob(3, "success");

		for (let round = 0; round < 6; round++) {
			github.failNext("getJob", new GitHubError("Server Error", 502));
			await loop.round();
		}

		expect(onGitHub(history)).toEqual([]);
		expect(events).toContainEqual({
			type: "error",
			message:
				"How job 3 of me/app ended on GitHub could not be read: Server Error; the job has no history row",
		});
		const asked = github.calls.filter(({ method }) => method === "getJob");
		expect(asked).toHaveLength(5);
	});

	test("keeps following a job whose run leaves the poll for a moment now and then", async () => {
		const github = new LaggingGitHub();
		const { history, events, loop } = await setup({ github });
		history.add(ranOnMacBefore);
		await loop.setPaused(true);
		github.startHostedJob(unit(3));
		await loop.round();

		// GitHub's list of runs in progress leaves the run out for 3 rounds, twice.
		for (let gap = 0; gap < 2; gap++) {
			github.lagging.add(runOf(3).runId);
			for (let round = 0; round < 3; round++) await loop.round();
			github.lagging.clear();
			await loop.round();
		}
		github.finishJob(3, "success");
		await loop.round();

		expect(onGitHub(history)).toEqual([
			expect.objectContaining({ jobId: 3, githubReason: "mac-offline" }),
		]);
		expect(events).not.toContainEqual(
			expect.objectContaining({ type: "error" }),
		);
	});

	test("records no job first seen while the gate was online, even once the Mac is offline", async () => {
		const { github, history, loop } = await setup();
		history.add(ranOnMacBefore);
		await loop.round();

		// pick-runner sent it to GitHub for its own reason, such as no token.
		github.startHostedJob(unit(3));
		await loop.round();
		await loop.setPaused(true);
		await loop.round();
		github.finishJob(3, "success");
		await loop.round();

		expect(onGitHub(history)).toEqual([]);
	});

	test("records no job whose workflow and name never ran on the Mac, such as the pick job", async () => {
		const { github, history, loop } = await setup({
			repos: [repo("me/app"), repo("me/site")],
		});
		history.add(ranOnMacBefore);
		await loop.setPaused(true);

		github.startHostedJob(unit(3, { name: "pick" }));
		github.startHostedJob(unit(4, { workflowName: "Deploy" }));
		github.startHostedJob(job(5, "me/site", { name: "unit" }));
		await loop.round();
		github.finishJob(3, "success");
		github.finishJob(4, "success");
		github.finishJob(5, "success");
		await loop.round();

		expect(onGitHub(history)).toEqual([]);
	});

	test("records no job of a fork's pull request, which never goes to the Mac", async () => {
		const { github, history, loop } = await setup();
		history.add(ranOnMacBefore);
		await loop.setPaused(true);

		github.startHostedJob(
			unit(3, { event: "pull_request", headRepository: "fork/app" }),
		);
		await loop.round();
		github.finishJob(3, "success");
		await loop.round();

		expect(onGitHub(history)).toEqual([]);
	});

	test("records no job of a run drained on quit, whose jobs have their row already", async () => {
		const { github, history, loop } = await setup();
		history.add(ranOnMacBefore);
		const run = runOf(3);
		history.add({
			...ranOnMacBefore,
			runUrl: run.runUrl,
			jobId: 3,
			place: "github",
			githubReason: "drained",
			result: "cancelled",
		});

		// The app starts again while the re-run's jobs run on GitHub.
		github.startHostedJob(unit(4, run));
		await loop.round();
		github.finishJob(4, "success");
		await loop.round();

		expect(onGitHub(history).map(({ jobId }) => jobId)).toEqual([3]);
	});
});

/** GitHub whose next one-time runner is made only when the test says so. */
class HeldGitHub extends FakeGitHub {
	holding = false;
	#release = () => {};

	release(): void {
		this.#release();
	}

	override async createJitRunner(repo: string, runnerName: string) {
		this.holding = true;
		await new Promise<void>((resolve) => (this.#release = resolve));
		return super.createJitRunner(repo, runnerName);
	}
}

/** GitHub whose poll leaves out the other jobs of the runs in `lagging`, as its lists of runs can for a moment. */
class LaggingGitHub extends FakeGitHub {
	readonly lagging = new Set<number>();

	override async poll(repo: string) {
		const poll = await super.poll(repo);
		const others = poll.others.filter(({ runId }) => !this.lagging.has(runId));
		return { ...poll, others };
	}
}

/** GitHub that, once asked to, answers its next poll only when the test says so. */
class HeldPollGitHub extends FakeGitHub {
	holding = false;
	#hold = false;
	#release = () => {};

	holdNextPoll(): void {
		this.#hold = true;
	}

	release(): void {
		this.#release();
	}

	override async poll(repo: string) {
		if (this.#hold) {
			this.#hold = false;
			this.holding = true;
			await new Promise<void>((resolve) => (this.#release = resolve));
		}
		return super.poll(repo);
	}
}

/** GitHub whose cancelled runs stay queued until the test says so. */
class SlowCancelGitHub extends FakeGitHub {
	override async cancelRun(repo: string, runId: number): Promise<void> {
		this.calls.push({ method: "cancelRun", args: [repo, runId] });
	}

	async cancelNow(runId: number): Promise<void> {
		await super.cancelRun("me/app", runId);
	}
}

/** Docker whose next job container starts only when the test says so. */
class HeldEngine extends FakeContainerEngine {
	holding = false;
	#release = () => {};

	release(): void {
		this.#release();
	}

	override async startJob(spec: JobSpec): Promise<void> {
		this.holding = true;
		await new Promise<void>((resolve) => (this.#release = resolve));
		return super.startJob(spec);
	}
}

/** Job logs whose next log file is ready only when the test says so. */
class HeldJobLogs extends FakeJobLogs {
	holding = false;
	#release = () => {};

	release(): void {
		this.#release();
	}

	override async logFile(jobName: string): Promise<string> {
		this.holding = true;
		await new Promise<void>((resolve) => (this.#release = resolve));
		return super.logFile(jobName);
	}
}

/** A clock that moves on a millisecond at every look, as the real one does. */
class TickingClock extends FakeClock {
	override now(): Date {
		this.advance(1);
		return super.now();
	}
}
