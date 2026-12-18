import { describe, expect, test } from "vite-plus/test";
import {
	TEST_DIND_IMAGE,
	TEST_JOB_IMAGE,
	dockerEngine,
	dockerWithImages,
} from "./docker-setup.ts";
import { ContainerEngineError } from "./engine.ts";
import { FakeDocker } from "./fake-docker.ts";

describe("DockerEngine.prepare", () => {
	test("pulls the images that are missing, and only those", async () => {
		const docker = new FakeDocker();
		const engine = dockerEngine(docker);
		docker.images.add(TEST_JOB_IMAGE);

		await engine.prepare();

		expect(docker.events.filter((event) => event.startsWith("pull"))).toEqual([
			`pull ${TEST_DIND_IMAGE}`,
		]);
	});

	test("fills the volume with the runner's externals from the job image", async () => {
		const docker = new FakeDocker();
		const engine = dockerEngine(docker);

		await engine.prepare();

		const volume = "backyard-externals-backyard-runner-test";
		expect(docker.volumes.get(volume)).toEqual({
			"backyard.role": "externals",
		});
		expect(docker.removed.get(`${volume}-fill`)?.settings).toEqual({
			image: TEST_JOB_IMAGE,
			user: "root",
			entrypoint: ["sh", "-c"],
			command: [
				"test -e /externals/.backyard-filled || { cp -a /home/runner/externals/. /externals/ && touch /externals/.backyard-filled; }",
			],
			env: {},
			labels: { "backyard.role": "helper" },
			mounts: [
				{
					type: "volume",
					source: volume,
					target: "/externals",
					readOnly: false,
				},
			],
			network: "none",
			privileged: false,
		});
		expect(docker.containers.size).toBe(0);
	});

	test("fails when the externals cannot be copied, and removes the helper", async () => {
		const docker = new FakeDocker();
		const engine = dockerEngine(docker);
		docker.onRun = (name) => docker.exit(name, 1);

		await expect(engine.prepare()).rejects.toMatchObject({
			name: "ContainerEngineError",
			message: expect.stringContaining("exited with code 1"),
		});
		expect(docker.containers.size).toBe(0);
	});

	test("removes the helper whose start failed, so the next prepare can run it again", async () => {
		const docker = new FakeDocker();
		const engine = dockerEngine(docker);
		docker.onRun = () => {
			throw new ContainerEngineError("error mounting volume", 500);
		};

		await expect(engine.prepare()).rejects.toThrow("error mounting volume");
		expect(docker.containers.size).toBe(0);

		docker.onRun = (name) => docker.exit(name, 0);
		await engine.prepare();
	});

	test("reports why the helper failed, also when removing it fails", async () => {
		const docker = new FakeDocker();
		const engine = dockerEngine(docker);
		docker.onRun = (name) => docker.exit(name, 1);
		docker.removeContainer = async () => {
			throw new ContainerEngineError("removal already in progress", 409);
		};

		await expect(engine.prepare()).rejects.toThrow("exited with code 1");
	});

	test("removes the externals of older job images that no job uses", async () => {
		const docker = dockerWithImages();
		const engine = dockerEngine(docker);
		const externals = { "backyard.role": "externals" };
		docker.volumes.set("backyard-externals-backyard-runner-1", externals);
		docker.volumes.set("backyard-externals-backyard-runner-2", externals);
		docker.volumes.set("backyard-cache-me.app", { "backyard.role": "cache" });
		await docker.runContainer("backyard-jit-1-dind", {
			image: TEST_DIND_IMAGE,
			command: [],
			env: {},
			labels: {},
			mounts: [
				{
					type: "volume",
					source: "backyard-externals-backyard-runner-2",
					target: "/home/runner/externals",
					readOnly: true,
				},
			],
			privileged: true,
		});

		await engine.prepare();

		expect([...docker.volumes.keys()]).toEqual([
			"backyard-externals-backyard-runner-2",
			"backyard-cache-me.app",
			"backyard-externals-backyard-runner-test",
		]);
	});
});
