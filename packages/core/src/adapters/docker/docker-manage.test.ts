import { describe, expect, test } from "vite-plus/test";
import {
	dockerEngine,
	dockerWithImages,
	spec,
	TEST_DIND_IMAGE,
	TEST_JOB_IMAGE,
} from "./docker-setup.ts";

describe("DockerEngine.isReachable", () => {
	test("is true while Docker answers, and false when it does not", async () => {
		const docker = dockerWithImages();
		const engine = dockerEngine(docker);
		expect(await engine.isReachable()).toBe(true);

		docker.reachable = false;
		expect(await engine.isReachable()).toBe(false);
	});
});

describe("DockerEngine.waitForExit", () => {
	test("answers the job container's exit code", async () => {
		const docker = dockerWithImages();
		const engine = dockerEngine(docker);
		await engine.startJob(spec());

		const exit = engine.waitForExit("backyard-jit-1");
		docker.exit("backyard-jit-1", 3);

		expect(await exit).toBe(3);
	});

	test("fails for a container that is gone", async () => {
		const engine = dockerEngine(dockerWithImages());

		await expect(engine.waitForExit("gone")).rejects.toMatchObject({
			name: "ContainerEngineError",
			status: 404,
		});
	});
});

async function collect(lines: AsyncIterable<string>): Promise<string[]> {
	const all: string[] = [];
	for await (const line of lines) all.push(line);
	return all;
}

describe("DockerEngine.output", () => {
	test("follows the job container's output, line by line, until it stops", async () => {
		const docker = dockerWithImages();
		const engine = dockerEngine(docker);
		await engine.startJob(spec());
		docker.print("backyard-jit-1", "√ Connected to GitHub\r\n\nListen");

		const lines = collect(engine.output("backyard-jit-1"));
		docker.print("backyard-jit-1", "ing for Jobs\nRunning job: test\nlast");
		docker.exit("backyard-jit-1", 0);

		expect(await lines).toEqual([
			"√ Connected to GitHub",
			"",
			"Listening for Jobs",
			"Running job: test",
			"last",
		]);
	});

	test("splits a line longer than 64 KB into pieces, also while it comes", async () => {
		const docker = dockerWithImages();
		const engine = dockerEngine(docker);
		await engine.startJob(spec());
		const lines = collect(engine.output("backyard-jit-1"));

		docker.print("backyard-jit-1", `${"c".repeat(70_000)}\n`);
		docker.print("backyard-jit-1", "a".repeat(65_536));
		docker.print("backyard-jit-1", "b".repeat(70_000));
		docker.print("backyard-jit-1", "\nend");
		docker.exit("backyard-jit-1", 0);

		expect((await lines).map((line) => [line[0], line.length])).toEqual([
			["c", 65_536],
			["c", 4_464],
			["a", 65_536],
			["b", 65_536],
			["b", 4_464],
			["e", 3],
		]);
	});
});

describe("DockerEngine.stopJob", () => {
	test("gives the runner ten seconds, and is no error once it has stopped or is gone", async () => {
		const docker = dockerWithImages();
		const engine = dockerEngine(docker);
		await engine.startJob(spec());

		await engine.stopJob("backyard-jit-1");
		await engine.stopJob("backyard-jit-1");
		await engine.stopJob("gone");

		expect(docker.events.filter((event) => event.startsWith("stop"))).toEqual([
			"stop backyard-jit-1 10",
		]);
		expect(await engine.waitForExit("backyard-jit-1")).toBe(143);
	});
});

describe("DockerEngine.removeJob", () => {
	test("removes the job container, its Docker-in-Docker and its volumes, and keeps the cache", async () => {
		const docker = dockerWithImages();
		const engine = dockerEngine(docker);
		await engine.prepare();
		await engine.startJob(spec({ dockerAccess: true }));

		await engine.removeJob("backyard-jit-1");

		expect(docker.containers.size).toBe(0);
		expect([...docker.volumes.keys()]).toEqual([
			"backyard-externals-backyard-runner-test",
			"backyard-cache-me.app",
		]);
	});

	test("is no error when the job is gone already", async () => {
		const engine = dockerEngine(dockerWithImages());
		await engine.startJob(spec());

		await engine.removeJob("backyard-jit-1");
		await engine.removeJob("backyard-jit-1");
	});

	test("tries every part, then reports what failed", async () => {
		const docker = dockerWithImages();
		const engine = dockerEngine(docker);
		await engine.prepare();
		await engine.startJob(spec({ dockerAccess: true }));
		await docker.runContainer("stray", {
			image: TEST_JOB_IMAGE,
			command: [],
			env: {},
			labels: {},
			mounts: [
				{
					type: "volume",
					source: "backyard-jit-1-work",
					target: "/work",
					readOnly: false,
				},
			],
			privileged: false,
		});

		await expect(engine.removeJob("backyard-jit-1")).rejects.toMatchObject({
			name: "ContainerEngineError",
			message: "Removing backyard-jit-1: backyard-jit-1-work is in use",
		});
		expect([...docker.containers.keys()]).toEqual(["stray"]);
		expect(docker.volumes.has("backyard-jit-1-socket")).toBe(false);
		expect(docker.volumes.has("backyard-jit-1-docker")).toBe(false);
	});
});

describe("DockerEngine.listJobs", () => {
	test("answers Backyard's job containers, running or not, and nothing else", async () => {
		const docker = dockerWithImages();
		const engine = dockerEngine(docker);
		await engine.prepare();
		await engine.startJob(spec({ name: "backyard-jit-1", dockerAccess: true }));
		await engine.startJob(
			spec({ name: "backyard-jit-2", repo: "me/other", runnerId: 8 }),
		);
		docker.exit("backyard-jit-2", 0);
		docker.images.add("postgres");
		await docker.runContainer("postgres", {
			image: "postgres",
			command: [],
			env: {},
			labels: {},
			mounts: [],
			privileged: false,
		});

		expect(await engine.listJobs()).toEqual([
			{
				name: "backyard-jit-1",
				repo: "me/app",
				runnerId: 7,
				running: true,
				createdAt: expect.any(Date),
			},
			{
				name: "backyard-jit-2",
				repo: "me/other",
				runnerId: 8,
				running: false,
				createdAt: expect.any(Date),
			},
		]);
	});
});

describe("DockerEngine.removeLeftovers", () => {
	test("keeps running jobs, and removes everything of jobs that no longer run", async () => {
		const docker = dockerWithImages();
		const engine = dockerEngine(docker);
		await engine.prepare();
		const job = (name: string) => spec({ name, dockerAccess: true });
		await engine.startJob(job("running"));
		await engine.startJob(job("ended"));
		docker.exit("ended", 0);
		// A crash between the Docker-in-Docker and the job container.
		await engine.startJob(job("half"));
		await docker.removeContainer("half");
		// A crash while filling the externals.
		docker.onRun = () => {};
		await docker.runContainer("backyard-externals-x-fill", {
			image: TEST_JOB_IMAGE,
			command: [],
			env: {},
			labels: { "backyard.role": "helper" },
			mounts: [],
			privileged: false,
		});
		docker.images.add("postgres");
		await docker.runContainer("postgres", {
			image: "postgres",
			command: [],
			env: {},
			labels: {},
			mounts: [],
			privileged: false,
		});

		expect(await engine.removeLeftovers()).toEqual(["ended"]);

		expect([...docker.containers.keys()]).toEqual([
			"running-dind",
			"running",
			"postgres",
		]);
		expect([...docker.volumes.keys()]).toEqual([
			"backyard-externals-backyard-runner-test",
			"backyard-cache-me.app",
			"running-work",
			"running-socket",
			"running-docker",
		]);
	});
});

describe("DockerEngine.images", () => {
	test("names the images it starts jobs from, for the window", () => {
		expect(dockerEngine(dockerWithImages()).images).toEqual({
			job: TEST_JOB_IMAGE,
			dind: TEST_DIND_IMAGE,
		});
	});
});

describe("DockerEngine.clearCache", () => {
	test("removes the repo's cache volume, named in any case, so its next job starts with an empty one", async () => {
		const docker = dockerWithImages();
		const engine = dockerEngine(docker);
		await engine.startJob(spec());
		await engine.removeJob("backyard-jit-1");

		await engine.clearCache("Me/App");

		expect(docker.volumes.has("backyard-cache-me.app")).toBe(false);
		await engine.startJob(spec({ name: "backyard-jit-2" }));
		expect(docker.volumes.has("backyard-cache-me.app")).toBe(true);
	});

	test("is no error for a repo whose jobs never ran", async () => {
		await expect(
			dockerEngine(dockerWithImages()).clearCache("me/app"),
		).resolves.toBeUndefined();
	});

	test("refuses while a job container of the repo mounts it, and keeps it", async () => {
		const docker = dockerWithImages();
		const engine = dockerEngine(docker);
		await engine.startJob(spec());

		await expect(engine.clearCache("me/app")).rejects.toMatchObject({
			name: "ContainerEngineError",
			status: 409,
		});
		expect(docker.volumes.has("backyard-cache-me.app")).toBe(true);
	});
});
