/**
 * The contract of `ContainerEngine`: the same cases against every engine the
 * app can be given, so a fake that drifts from the real engine fails here
 * rather than letting the app's tests pass on behaviour the real one lacks.
 * The fakes always run; the real `DockerEngine` on a real Docker runs only
 * with `BACKYARD_DOCKER_TESTS=1`, as the integration test does:
 *
 *   BACKYARD_DOCKER_TESTS=1 bun run test packages/core/src/adapters/docker/engine.contract.test.ts
 *
 * Run that one only on a Docker that Backyard does not use: the leftovers
 * case removes every job there that has ended, as the integration test
 * does. On the Mac, leave that case out with `-t '^(?!.*leftovers)'`.
 * CI runs this file and the integration test one after the other, as each
 * would remove the other's ended jobs.
 *
 * A job's container plays a script the test gives it: the fakes play it
 * themselves, the real one runs it as its `run.sh`.
 */
import { chmod, mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Docker from "dockerode";
import {
	afterAll,
	beforeAll,
	describe,
	expect,
	test,
	vi,
} from "vite-plus/test";
import type { RepoName } from "../github/github.ts";
import { buildJobImage } from "./docker-test-image.ts";
import { DockerEngine } from "./docker.ts";
import { dockerodeApi } from "./dockerode.ts";
import type { ContainerEngine, JobSpec } from "./engine.ts";
import { FakeDocker } from "./fake-docker.ts";
import { FakeContainerEngine } from "./fake.ts";

const enabled = process.env.BACKYARD_DOCKER_TESTS === "1";
const MINUTE = 60_000;
const REPO = "backyard-tests/contract";
const CONTRACT_IMAGE = "backyard-runner-contract:local";

/** Runs the script the test put in the runner's registration. */
const RUN_SH = `#!/bin/sh
exec sh -c "$ACTIONS_RUNNER_INPUT_JITCONFIG"
`;

/** What a job's container does. */
interface Script {
	/** The lines it prints, one after the other. */
	lines: string[];
	/** The code it then exits with; without one it runs until it is stopped. */
	exitCode?: number;
}

/** An engine under test, and how to give it a job. */
interface Subject {
	engine: ContainerEngine;
	/** A job of a fresh name whose container plays `script`. */
	job(script: Script, repo?: RepoName): Promise<JobSpec>;
	/** Removes what the tests left. */
	cleanUp(): Promise<void>;
}

const suffix = Math.random().toString(36).slice(2, 8);

/** Hands out fresh job names, and keeps them for the clean-up. */
class Jobs {
	readonly names: string[] = [];
	readonly repos = new Set<RepoName>();

	next(repo: RepoName): { name: string; runnerId: number } {
		const name = `backyard-contract-${this.names.length}-${suffix}`;
		this.names.push(name);
		this.repos.add(repo);
		return { name, runnerId: this.names.length };
	}
}

function jobSpec(
	{ name, runnerId }: { name: string; runnerId: number },
	repo: RepoName,
	encodedJitConfig: string,
	diagFolder: string,
): JobSpec {
	return {
		name,
		repo,
		runnerId,
		encodedJitConfig,
		diagFolder,
		dockerAccess: false,
	};
}

/** Jobs whose scripts a fake plays itself, by the job's name. */
function playedJobs(): Pick<Subject, "job"> & { scripts: Map<string, Script> } {
	const jobs = new Jobs();
	const scripts = new Map<string, Script>();
	return {
		scripts,
		async job(script, repo = REPO) {
			const spec = jobSpec(jobs.next(repo), repo, "jit", "/diag");
			scripts.set(spec.name, script);
			return spec;
		},
	};
}

/** `FakeContainerEngine`, with each job's container playing its script. */
async function fakeEngine(): Promise<Subject> {
	const { scripts, job } = playedJobs();
	class ScriptedEngine extends FakeContainerEngine {
		override async startJob(job: JobSpec): Promise<void> {
			await super.startJob(job);
			const script = scripts.get(job.name);
			for (const line of script?.lines ?? []) this.print(job.name, line);
			if (script?.exitCode !== undefined) this.exit(job.name, script.exitCode);
		}
	}
	return { engine: new ScriptedEngine(), job, async cleanUp() {} };
}

/** `DockerEngine` on `FakeDocker`, with each job's container playing its script. */
async function engineOnFakeDocker(): Promise<Subject> {
	const { scripts, job } = playedJobs();
	const docker = new FakeDocker();
	const runHelpers = docker.onRun;
	docker.onRun = (name, container) => {
		runHelpers(name, container);
		const script = scripts.get(name);
		if (script === undefined) return;
		for (const line of script.lines) docker.print(name, `${line}\n`);
		if (script.exitCode !== undefined) docker.exit(name, script.exitCode);
	};
	const engine = new DockerEngine({ docker });
	// As on the real Docker, which has the image built for the tests.
	docker.images.add(engine.images.job);
	return { engine, job, async cleanUp() {} };
}

/**
 * `DockerEngine` on a real Docker, running jobs in an image whose `run.sh`
 * runs the script in the registration.
 */
async function engineOnRealDocker(): Promise<Subject> {
	const connection = { socketPath: "/var/run/docker.sock" };
	await buildJobImage(new Docker(connection), CONTRACT_IMAGE, RUN_SH);
	const folder = await mkdtemp(join(tmpdir(), "backyard-contract-"));
	const jobs = new Jobs();
	const engine = new DockerEngine({
		docker: dockerodeApi(connection),
		jobImage: CONTRACT_IMAGE,
	});
	return {
		engine,
		async job(script, repo = REPO) {
			const name = jobs.next(repo);
			const diagFolder = join(folder, name.name);
			// The runner (uid 1001) writes its log there.
			await mkdir(diagFolder);
			await chmod(diagFolder, 0o777);
			return jobSpec(name, repo, shellScript(script), diagFolder);
		},
		async cleanUp() {
			for (const name of jobs.names) {
				await engine.removeJob(name).catch(() => undefined);
			}
			for (const repo of jobs.repos) {
				await engine.clearCache(repo).catch(() => undefined);
			}
			await rm(folder, { recursive: true, force: true });
		},
	};
}

/**
 * The script as shell. One that runs until it is stopped ends on SIGTERM as
 * a process that handles it does; `wait` returns as the signal comes.
 */
function shellScript({ lines, exitCode }: Script): string {
	const print = lines.map((line) => `echo ${quote(line)}`).join("; ");
	const end =
		exitCode === undefined
			? "trap 'exit 143' TERM; sleep 600 & wait"
			: `exit ${exitCode}`;
	return print ? `${print}; ${end}` : end;
}

function quote(text: string): string {
	return `'${text.replaceAll("'", `'\\''`)}'`;
}

async function collect(lines: AsyncIterable<string>): Promise<string[]> {
	const all: string[] = [];
	for await (const line of lines) all.push(line);
	return all;
}

const subjects: Array<[string, () => Promise<Subject>, boolean]> = [
	["FakeContainerEngine", fakeEngine, true],
	["DockerEngine on FakeDocker", engineOnFakeDocker, true],
	["DockerEngine on a real Docker", engineOnRealDocker, enabled],
];

describe.each(subjects)("%s", (_name, setUp, run) => {
	let subject: Subject;

	beforeAll(async () => {
		if (run) subject = await setUp();
	}, 15 * MINUTE);

	afterAll(async () => {
		if (run) await subject.cleanUp();
	}, MINUTE);

	test.runIf(run)(
		"runs a job: its output, line by line, then its exit code",
		async () => {
			const { engine } = subject;
			const spec = await subject.job({
				lines: ["Listening for Jobs", "Running job: test"],
				exitCode: 3,
			});

			await engine.startJob(spec);

			const output = collect(engine.output(spec.name));
			expect(await engine.waitForExit(spec.name)).toBe(3);
			expect(await output).toEqual(["Listening for Jobs", "Running job: test"]);
		},
		MINUTE,
	);

	test.runIf(run)(
		"lists a job with its repo and runner id, running until it is stopped; stopping one that has ended or is gone is no error",
		async () => {
			const { engine } = subject;
			const spec = await subject.job({ lines: [] });
			await engine.startJob(spec);

			expect(await engine.listJobs()).toContainEqual({
				name: spec.name,
				repo: REPO,
				runnerId: spec.runnerId,
				running: true,
				createdAt: expect.any(Date),
			});
			await engine.stopJob(spec.name);
			await engine.waitForExit(spec.name);
			await listedAsEnded(engine, spec.name);
			await engine.stopJob(spec.name);
			await engine.stopJob(`${spec.name}-gone`);
		},
		MINUTE,
	);

	test.runIf(run)(
		"removes a running job, which ends the wait and the output in flight; removing it again is no error",
		async () => {
			const { engine } = subject;
			const spec = await subject.job({ lines: [] });
			await engine.startJob(spec);
			const output = collect(engine.output(spec.name));
			const exit = engine.waitForExit(spec.name);

			await engine.removeJob(spec.name);
			await engine.removeJob(spec.name);

			expect(await exit).toBe(137);
			expect(await output).toEqual([]);
			expect(await jobNames(engine)).not.toContain(spec.name);
		},
		MINUTE,
	);

	test.runIf(run)(
		"refuses the wait and the output of a job that is gone with 404",
		async () => {
			const { engine } = subject;
			const gone = { name: "ContainerEngineError", status: 404 };

			await expect(
				engine.waitForExit("backyard-contract-gone"),
			).rejects.toMatchObject(gone);
			await expect(
				collect(engine.output("backyard-contract-gone")),
			).rejects.toMatchObject(gone);
		},
		MINUTE,
	);

	test.runIf(run)("answers that it is reachable", async () => {
		expect(await subject.engine.isReachable()).toBe(true);
	});

	test.runIf(run)(
		"refuses a name in use with 409, also once its job has ended",
		async () => {
			const { engine } = subject;
			const spec = await subject.job({ lines: [], exitCode: 0 });
			await engine.startJob(spec);
			await engine.waitForExit(spec.name);

			await expect(engine.startJob(spec)).rejects.toMatchObject({
				name: "ContainerEngineError",
				status: 409,
			});
		},
		MINUTE,
	);

	test.runIf(run)(
		"clears a repo's cache only once no job of the repo is left, whatever the case of its name",
		async () => {
			// A repo of its own, so no other case's job holds its cache.
			const repo = "backyard-tests/contract-cache";
			const { engine } = subject;
			const spec = await subject.job({ lines: [], exitCode: 0 }, repo);
			await engine.startJob(spec);
			await engine.waitForExit(spec.name);

			await expect(
				engine.clearCache("Backyard-Tests/Contract-Cache"),
			).rejects.toMatchObject({ name: "ContainerEngineError", status: 409 });
			await engine.removeJob(spec.name);
			await engine.clearCache(repo);
			await engine.clearCache(repo);
		},
		MINUTE,
	);

	test.runIf(run)(
		"refuses a job with Docker access before prepare, and leaves nothing of it",
		async () => {
			// No case calls prepare: on a real Docker it would also remove the
			// externals volumes of other job images.
			const { engine } = subject;
			const spec = await subject.job({ lines: [], exitCode: 0 });

			await expect(
				engine.startJob({ ...spec, dockerAccess: true }),
			).rejects.toMatchObject({ name: "ContainerEngineError" });
			expect(await jobNames(engine)).not.toContain(spec.name);
		},
		MINUTE,
	);

	test.runIf(run)(
		"removes the jobs that have ended as leftovers, and keeps the running ones",
		async () => {
			const { engine } = subject;
			const ended = await subject.job({ lines: [], exitCode: 0 });
			const running = await subject.job({ lines: [] });
			await engine.startJob(ended);
			await engine.startJob(running);
			await engine.waitForExit(ended.name);
			await listedAsEnded(engine, ended.name);

			const removed = await engine.removeLeftovers();

			expect(removed).toContain(ended.name);
			expect(removed).not.toContain(running.name);
			const left = await jobNames(engine);
			expect(left).toContain(running.name);
			expect(left).not.toContain(ended.name);
			await engine.removeJob(running.name);
		},
		MINUTE,
	);
});

async function jobNames(engine: ContainerEngine): Promise<string[]> {
	return (await engine.listJobs()).map(({ name }) => name);
}

/**
 * Until the engine lists the job as ended. Docker answers a wait as the
 * container stops, and may list it as running for a moment longer.
 */
async function listedAsEnded(engine: ContainerEngine, name: string) {
	await vi.waitFor(async () =>
		expect(await engine.listJobs()).toContainEqual(
			expect.objectContaining({ name, running: false }),
		),
	);
}
