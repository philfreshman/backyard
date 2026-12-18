import { describe, expect, test } from "vite-plus/test";
import { FakeClock } from "../adapters/clock/fake.ts";
import {
	ContainerEngineError,
	type JobSpec,
} from "../adapters/docker/engine.ts";
import { FakeContainerEngine } from "../adapters/docker/fake.ts";
import { FakeGitHub } from "../adapters/github/fake.ts";
import { FakeJobFolders, FakeJobLogs } from "../adapters/storage/fake.ts";
import { settingsSchema } from "../rules/settings.ts";
import { JobRunner } from "./job-runner.ts";

const NAME = "backyard-0000abcd";
const REPO = "me/app";
const JOB_RECORD = "22222222-2222-2222-2222-222222222222";
/** The line of the runner's trace that names the job's page. */
const JOB_ID_LINE = `[2026-12-01 10:00:05Z INFO JobDispatcher] Job ID ${JOB_RECORD}`;
/** The log copy's answer in `FakeJobFolders`. */
const COPY = {
	logPath: `/data/logs/${NAME}.log`,
	result: { bytes: 0, skippedPages: 0, truncated: false, refused: false },
};

/** A container engine that calls `starting` while it starts a container. */
class StartingEngine extends FakeContainerEngine {
	starting: () => void = () => undefined;

	override async startJob(job: JobSpec): Promise<void> {
		await super.startJob(job);
		this.starting();
	}
}

function setup() {
	const github = new FakeGitHub();
	const engine = new StartingEngine();
	const jobFolders = new FakeJobFolders();
	const jobLogs = new FakeJobLogs();
	const clock = new FakeClock();
	const appStops = new AbortController();
	const errors: string[] = [];
	const readyRound = Promise.withResolvers<void>();
	const waiting = Promise.withResolvers<void>();
	const runner = new JobRunner(NAME, REPO, clock.now(), {
		github,
		engine,
		jobFolders,
		jobLogs,
		clock,
		settings: settingsSchema.parse({}),
		appStopping: appStops.signal,
		nextReadyRound: () => {
			waiting.resolve();
			return readyRound.promise;
		},
		reportError: (message) => errors.push(message),
	});
	return {
		runner,
		github,
		engine,
		jobFolders,
		appStops,
		errors,
		/** Resolves once the runner waits for Docker to be ready again. */
		waitingForDocker: waiting.promise,
		/** The loop's next round finds Docker ready, or the app stops. */
		readyRound: () => readyRound.resolve(),
	};
}

/** A runner whose container runs. */
async function launched() {
	const context = setup();
	await context.runner.launch(false);
	return context;
}

describe("JobRunner.launch", () => {
	test("answers false and undoes the start when Docker cannot start the container", async () => {
		const { runner, github, engine, jobFolders, errors } = setup();
		engine.failNext("startJob", new ContainerEngineError("no such image", 500));

		expect(await runner.launch(false)).toEqual({
			started: false,
			leftover: false,
		});
		expect(github.runners.size).toBe(0);
		expect(jobFolders.folders.size).toBe(0);
		expect(errors).toEqual([
			`A runner for ${REPO} could not start: no such image`,
		]);
	});

	test("undoes a half start when the app stops while the container starts", async () => {
		const { runner, github, engine, jobFolders, appStops, errors } = setup();
		engine.starting = () => appStops.abort();

		expect(await runner.launch(false)).toEqual({
			started: false,
			leftover: false,
		});
		expect(engine.jobs.size).toBe(0);
		expect(github.runners.size).toBe(0);
		expect(jobFolders.folders.size).toBe(0);
		expect(errors).toEqual([]);
	});

	test("answers a leftover when the half-started container cannot be removed", async () => {
		const { runner, github, engine, jobFolders, appStops } = setup();
		engine.starting = () => appStops.abort();
		engine.failNext("removeJob", new ContainerEngineError("busy", 500));

		expect(await runner.launch(false)).toEqual({
			started: false,
			leftover: true,
		});
		expect(github.runners.size).toBe(0);
		expect(jobFolders.folders.size).toBe(0);
	});

	test("stops the container once it runs when a stop came during the start", async () => {
		const { runner, engine } = setup();
		engine.starting = () => void runner.stop();

		expect(await runner.launch(false)).toEqual({
			started: true,
			leftover: false,
		});
		expect(engine.calls.map(({ method }) => method)).toEqual([
			"startJob",
			"stopJob",
		]);
	});
});

describe("JobRunner.follow", () => {
	test("answers the log copy once the container has exited and is removed", async () => {
		const { runner, engine, jobFolders } = await launched();
		const following = runner.follow();
		engine.print(NAME, JOB_ID_LINE);
		engine.exit(NAME, 0);

		expect(await following).toEqual({ copy: COPY, leftover: false });
		expect(jobFolders.copies.get(NAME)?.record).toBe(JOB_RECORD);
		expect(engine.jobs.size).toBe(0);
		expect(jobFolders.folders.size).toBe(0);
	});

	test("leaves the copy without a job page when the trace names none", async () => {
		const { runner, engine, jobFolders } = await launched();
		const following = runner.follow();
		engine.print(NAME, "[2026-12-01 10:00:05Z INFO Runner] Listening for Jobs");
		engine.exit(NAME, 1);

		expect(await following).toEqual({ copy: COPY, leftover: false });
		expect(jobFolders.copies.get(NAME)?.record).toBeUndefined();
	});

	test("answers a leftover when Docker cannot remove the container", async () => {
		const { runner, engine, jobFolders } = await launched();
		engine.failNext("removeJob", new ContainerEngineError("busy", 500));
		const following = runner.follow();
		engine.exit(NAME, 0);

		expect(await following).toEqual({ copy: COPY, leftover: true });
		expect(engine.jobs.has(NAME)).toBe(true);
		expect(jobFolders.folders.size).toBe(0);
	});

	test("ends the job as usual when it is stopped while it runs", async () => {
		const { runner, engine } = await launched();
		const following = runner.follow();
		await runner.stop();

		expect(await following).toEqual({ copy: COPY, leftover: false });
		expect(runner.stopRequested).toBe(true);
		expect(engine.calls.map(({ method }) => method)).toContain("stopJob");
	});

	test("asks again once Docker is back, and ends the job as usual", async () => {
		const { runner, engine, waitingForDocker, readyRound } = await launched();
		engine.goAway();
		const following = runner.follow();
		await waitingForDocker;
		engine.comeBack();
		engine.exit(NAME, 0);
		readyRound();

		expect(await following).toEqual({ copy: COPY, leftover: false });
		expect(engine.jobs.size).toBe(0);
	});

	test("answers nothing and keeps the container when the app stops while Docker is away", async () => {
		const {
			runner,
			engine,
			jobFolders,
			appStops,
			waitingForDocker,
			readyRound,
		} = await launched();
		engine.goAway();
		const following = runner.follow();
		await waitingForDocker;
		appStops.abort();
		readyRound();

		expect(await following).toBeUndefined();
		expect(engine.jobs.has(NAME)).toBe(true);
		await runner.leave();
		expect(jobFolders.copies.get(NAME)?.finished).toBe(true);
	});
});
