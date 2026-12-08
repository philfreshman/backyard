import { describe, expect, test } from "vite-plus/test";
import {
	TEST_DIND_IMAGE,
	TEST_JOB_IMAGE,
	dockerEngine,
	spec,
} from "./docker-setup.ts";
import { ContainerEngineError } from "./engine.ts";
import { FakeDocker } from "./fake-docker.ts";

describe("DockerEngine.startJob", () => {
	test("gets the repo's cache volume and its _diag folder, and nothing else", async () => {
		const docker = new FakeDocker();
		const engine = dockerEngine(docker);

		await engine.startJob(spec());

		expect([...docker.containers.keys()]).toEqual(["backyard-jit-1"]);
		expect(docker.containers.get("backyard-jit-1")?.settings).toEqual({
			image: TEST_JOB_IMAGE,
			user: "runner",
			command: ["./run.sh"],
			env: { ACTIONS_RUNNER_INPUT_JITCONFIG: "eyJqaXQiOiJjb25maWcifQ==" },
			labels: {
				"backyard.role": "job",
				"backyard.job": "backyard-jit-1",
				"backyard.repo": "me/app",
				"backyard.runner-id": "7",
			},
			mounts: [
				{
					type: "volume",
					source: "backyard-cache-me.app",
					target: "/home/runner/.cache",
					readOnly: false,
				},
				{
					type: "bind",
					source: "/data/job-folders/backyard-jit-1",
					target: "/home/runner/_diag",
					readOnly: false,
				},
			],
			privileged: false,
		});
		expect(docker.volumes.get("backyard-cache-me.app")).toEqual({
			"backyard.role": "cache",
			"backyard.repo": "me/app",
		});
	});

	test("each repo has its own cache volume, whatever the case of its name", async () => {
		const docker = new FakeDocker();
		const engine = dockerEngine(docker);

		await engine.startJob(spec({ name: "backyard-jit-1", repo: "Me/App" }));
		await engine.startJob(spec({ name: "backyard-jit-2", repo: "me/app" }));
		await engine.startJob(spec({ name: "backyard-jit-3", repo: "me/other" }));

		expect([...docker.volumes.keys()]).toEqual([
			"backyard-cache-me.app",
			"backyard-cache-me.other",
		]);
	});

	test("gets the action archives read-only when the app has them", async () => {
		const docker = new FakeDocker();
		const engine = dockerEngine(docker, {
			actionArchivesFolder: "/data/action-archives",
		});

		await engine.startJob(spec());

		expect(docker.containers.get("backyard-jit-1")?.settings.mounts).toEqual([
			expect.objectContaining({ target: "/home/runner/.cache" }),
			{
				type: "bind",
				source: "/data/action-archives",
				target: "/home/runner/.cache/actions",
				readOnly: true,
			},
			expect.objectContaining({ target: "/home/runner/_diag" }),
		]);
	});

	test("with Docker access, runs next to its own rootless Docker-in-Docker", async () => {
		const docker = new FakeDocker();
		const engine = dockerEngine(docker);
		await engine.prepare();
		docker.events.length = 0;

		await engine.startJob(spec({ dockerAccess: true }));

		expect(docker.events).toEqual([
			"create volume backyard-cache-me.app",
			"create volume backyard-jit-1-work",
			"create volume backyard-jit-1-socket",
			"create volume backyard-jit-1-docker",
			"run backyard-jit-1-setup",
			"remove backyard-jit-1-setup",
			"run backyard-jit-1-dind",
			"exec backyard-jit-1-dind docker --host unix:///backyard-docker/docker.sock info",
			"run backyard-jit-1",
		]);
		const owned = { "backyard.job": "backyard-jit-1" };
		for (const role of ["work", "socket", "docker"]) {
			expect(docker.volumes.get(`backyard-jit-1-${role}`)).toEqual({
				"backyard.role": role,
				...owned,
			});
		}
		// Owned by uid 1001: the runner, and the user rootless Docker runs as.
		expect(docker.removed.get("backyard-jit-1-setup")?.settings).toEqual({
			image: TEST_JOB_IMAGE,
			user: "root",
			entrypoint: ["chown"],
			command: [
				"1001:1001",
				"/volumes/work",
				"/volumes/socket",
				"/volumes/docker",
			],
			env: {},
			labels: { "backyard.role": "helper", ...owned },
			mounts: ["work", "socket", "docker"].map((role) => ({
				type: "volume",
				source: `backyard-jit-1-${role}`,
				target: `/volumes/${role}`,
				readOnly: false,
			})),
			network: "none",
			privileged: false,
		});
		expect(docker.containers.get("backyard-jit-1-dind")?.settings).toEqual({
			image: TEST_DIND_IMAGE,
			command: [
				"dockerd-entrypoint.sh",
				"dockerd",
				"--host=unix:///backyard-docker/docker.sock",
				"--host=unix:///run/docker.sock",
			],
			env: { XDG_RUNTIME_DIR: "/tmp/backyard-runtime" },
			labels: { "backyard.role": "dind", ...owned },
			mounts: [
				{
					type: "volume",
					source: "backyard-jit-1-socket",
					target: "/backyard-docker",
					readOnly: false,
				},
				{
					type: "volume",
					source: "backyard-jit-1-docker",
					target: "/home/rootless/.local/share/docker",
					readOnly: false,
				},
				{
					type: "volume",
					source: "backyard-jit-1-work",
					target: "/home/runner/_work",
					readOnly: false,
				},
				{
					type: "volume",
					source: "backyard-externals-backyard-runner-test",
					target: "/home/runner/externals",
					readOnly: true,
				},
			],
			privileged: true,
		});
		const job = docker.containers.get("backyard-jit-1")?.settings;
		expect(job).toMatchObject({
			env: {
				ACTIONS_RUNNER_INPUT_JITCONFIG: "eyJqaXQiOiJjb25maWcifQ==",
				DOCKER_HOST: "unix:///backyard-docker/docker.sock",
			},
			network: "container:backyard-jit-1-dind",
			privileged: false,
		});
		expect(job?.mounts.map((mount) => [mount.source, mount.target])).toEqual([
			["backyard-cache-me.app", "/home/runner/.cache"],
			["/data/job-folders/backyard-jit-1", "/home/runner/_diag"],
			["backyard-jit-1-socket", "/backyard-docker"],
			["backyard-jit-1-work", "/home/runner/_work"],
		]);
	});

	test("starts the job only once its Docker answers", async () => {
		const docker = new FakeDocker();
		const engine = dockerEngine(docker);
		await engine.prepare();
		docker.execExitCodes.push(1, 1);

		await engine.startJob(spec({ dockerAccess: true }));

		expect(docker.events.slice(-4)).toEqual([
			"exec backyard-jit-1-dind docker --host unix:///backyard-docker/docker.sock info",
			"exec backyard-jit-1-dind docker --host unix:///backyard-docker/docker.sock info",
			"exec backyard-jit-1-dind docker --host unix:///backyard-docker/docker.sock info",
			"run backyard-jit-1",
		]);
	});

	test("starts no job, and removes what it made, when its Docker does not answer in time", async () => {
		const docker = new FakeDocker();
		const engine = dockerEngine(docker, { dindTimeoutMs: 0 });
		await engine.prepare();
		docker.execExitCodes.push(1);

		await expect(
			engine.startJob(spec({ dockerAccess: true })),
		).rejects.toMatchObject({
			name: "ContainerEngineError",
			message: "The Docker of backyard-jit-1-dind did not answer within 0 s",
		});
		expect(docker.containers.size).toBe(0);
		expect([...docker.volumes.keys()]).toEqual([
			"backyard-externals-backyard-runner-test",
			"backyard-cache-me.app",
		]);
	});

	test("stops waiting as soon as its Docker-in-Docker has exited", async () => {
		const docker = new FakeDocker();
		const engine = dockerEngine(docker);
		await engine.prepare();
		docker.onRun = (name) => {
			if (name.endsWith("-setup")) docker.exit(name, 0);
			if (name.endsWith("-dind")) docker.exit(name, 1);
		};

		await expect(
			engine.startJob(spec({ dockerAccess: true })),
		).rejects.toMatchObject({
			message: "backyard-jit-1-dind exited before its Docker answered",
		});
		expect(docker.containers.size).toBe(0);
	});

	test("removes its Docker-in-Docker when the job container does not start", async () => {
		const docker = new FakeDocker();
		const engine = dockerEngine(docker);
		await engine.prepare();
		docker.onRun = (name) => {
			if (name.endsWith("-setup")) docker.exit(name, 0);
			if (name === "backyard-jit-1") {
				throw new ContainerEngineError("no such image", 404);
			}
		};

		await expect(engine.startJob(spec({ dockerAccess: true }))).rejects.toThrow(
			"no such image",
		);
		expect(docker.containers.size).toBe(0);
		expect(docker.events.slice(-5)).toEqual([
			"remove backyard-jit-1",
			"remove backyard-jit-1-dind",
			"remove volume backyard-jit-1-work",
			"remove volume backyard-jit-1-socket",
			"remove volume backyard-jit-1-docker",
		]);
	});

	test("removes its volumes when the helper that sets their owner does not start", async () => {
		const docker = new FakeDocker();
		const engine = dockerEngine(docker);
		await engine.prepare();
		docker.onRun = (name) => {
			if (name.endsWith("-setup")) {
				throw new ContainerEngineError("error mounting volume", 500);
			}
		};

		await expect(engine.startJob(spec({ dockerAccess: true }))).rejects.toThrow(
			"error mounting volume",
		);
		expect(docker.containers.size).toBe(0);
		expect([...docker.volumes.keys()]).toEqual([
			"backyard-externals-backyard-runner-test",
			"backyard-cache-me.app",
		]);
	});

	test("refuses a name in use, and leaves that container alone", async () => {
		const docker = new FakeDocker();
		const engine = dockerEngine(docker);
		await engine.startJob(spec());

		await expect(engine.startJob(spec())).rejects.toMatchObject({
			name: "ContainerEngineError",
			status: 409,
		});
		expect(docker.containers.get("backyard-jit-1")?.running).toBe(true);
	});

	test("with Docker access, needs prepare first, for the runner's externals", async () => {
		const docker = new FakeDocker();
		const engine = dockerEngine(docker);

		await expect(engine.startJob(spec({ dockerAccess: true }))).rejects.toThrow(
			"prepare",
		);
		expect(docker.containers.size).toBe(0);
	});
});
