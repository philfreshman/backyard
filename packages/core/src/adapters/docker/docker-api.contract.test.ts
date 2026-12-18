/**
 * The contract of `DockerApi`, the calls `DockerEngine` makes to Docker: the
 * same cases against `FakeDocker`, which `DockerEngine`'s tests stand on,
 * and with `BACKYARD_DOCKER_TESTS=1` against `dockerodeApi` on a real
 * Docker, so the fake cannot drift from what Docker answers:
 *
 *   BACKYARD_DOCKER_TESTS=1 bun run test packages/core/src/adapters/docker/docker-api.contract.test.ts
 *
 * Its containers and volumes carry a label of this run only, and no label
 * of Backyard's, so neither Backyard nor the other tests touch them. A
 * container plays a script the case gives it: the fake plays it itself, the
 * real one runs it with `sh` in the pinned job image.
 */
import { afterAll, beforeAll, describe, expect, test } from "vite-plus/test";
import type { ContainerSettings, DockerApi, Mount } from "./docker-api.ts";
import { JOB_IMAGE } from "./docker.ts";
import { dockerodeApi } from "./dockerode.ts";
import { FakeDocker } from "./fake-docker.ts";

const enabled = process.env.BACKYARD_DOCKER_TESTS === "1";
const MINUTE = 60_000;
const PING_TIMEOUT_MS = 5_000;
const EXEC_TIMEOUT_MS = 10_000;
const STOP_SECONDS = 5;
const MISSING_IMAGE = "backyard-contract-missing:none";

const suffix = Math.random().toString(36).slice(2, 8);
/** The label on everything of this run, given as `key=value` to a list. */
const RUN_LABEL = "backyard-api-contract";

/** What a container does. */
interface Script {
	/** The text it prints. */
	output: string;
	/** The code it then exits with; without one it runs until it is stopped. */
	exitCode?: number;
}

/** A Docker under test, and how to make a container of it. */
interface Subject {
	docker: DockerApi;
	/** An image the Docker has. */
	image: string;
	/** Settings for a container that plays `script`. */
	container(name: string, script: Script, mounts?: Mount[]): ContainerSettings;
}

/** Hands out names no other run of the tests uses. */
let count = 0;
function fresh(what: string): string {
	count += 1;
	return `backyard-api-contract-${what}-${count}-${suffix}`;
}

function settings(
	image: string,
	command: string[],
	mounts: Mount[],
): ContainerSettings {
	return {
		image,
		entrypoint: ["sh", "-c"],
		command,
		env: {},
		labels: { [RUN_LABEL]: suffix },
		mounts,
		network: "none",
		privileged: false,
	};
}

function fakeDocker(): Subject {
	const docker = new FakeDocker();
	const image = "backyard-runner:fake";
	docker.images.add(image);
	const scripts = new Map<string, Script>();
	docker.onRun = (name) => {
		const script = scripts.get(name);
		if (script === undefined) return;
		if (script.output) docker.print(name, script.output);
		if (script.exitCode !== undefined) docker.exit(name, script.exitCode);
	};
	return {
		docker,
		image,
		container(name, script, mounts = []) {
			scripts.set(name, script);
			return settings(image, [], mounts);
		},
	};
}

async function realDocker(): Promise<Subject> {
	const docker = dockerodeApi({ socketPath: "/var/run/docker.sock" });
	if (!(await docker.hasImage(JOB_IMAGE))) await docker.pullImage(JOB_IMAGE);
	return {
		docker,
		image: JOB_IMAGE,
		container(_name, script, mounts = []) {
			return settings(JOB_IMAGE, [shellScript(script)], mounts);
		},
	};
}

/**
 * The script as shell. One that runs until it is stopped ends on SIGTERM as
 * a process that handles it does; `wait` returns as the signal comes.
 */
function shellScript({ output, exitCode }: Script): string {
	const print = `printf '%s' '${output.replaceAll("'", `'\\''`)}'`;
	const end =
		exitCode === undefined
			? "trap 'exit 143' TERM; sleep 600 & wait"
			: `exit ${exitCode}`;
	return `${print}; ${end}`;
}

/** Removes the containers and volumes of this run. */
async function cleanUp(docker: DockerApi): Promise<void> {
	const label = `${RUN_LABEL}=${suffix}`;
	for (const { name } of await docker.listContainers(label)) {
		await docker.removeContainer(name).catch(() => undefined);
	}
	for (const { name } of await docker.listVolumes(label)) {
		await docker.removeVolume(name).catch(() => undefined);
	}
}

async function collect(chunks: AsyncIterable<string>): Promise<string> {
	let all = "";
	for await (const chunk of chunks) all += chunk;
	return all;
}

const subjects: Array<[string, () => Promise<Subject> | Subject, boolean]> = [
	["FakeDocker", fakeDocker, true],
	["dockerodeApi on a real Docker", realDocker, enabled],
];

describe.each(subjects)("%s", (_name, setUp, run) => {
	let subject: Subject;

	beforeAll(async () => {
		if (run) subject = await setUp();
	}, 15 * MINUTE);

	afterAll(async () => {
		if (run) await cleanUp(subject.docker);
	}, MINUTE);

	test.runIf(run)("answers a ping", async () => {
		await subject.docker.ping(PING_TIMEOUT_MS);
	});

	test.runIf(run)(
		"runs a container to its end: its output, its exit code and its listing",
		async () => {
			const { docker } = subject;
			const name = fresh("ends");
			await docker.runContainer(
				name,
				subject.container(name, { output: "a line\nand half", exitCode: 3 }),
			);

			expect(await docker.waitForExit(name)).toBe(3);
			expect(await collect(docker.logs(name))).toBe("a line\nand half");
			expect(await docker.isRunning(name)).toBe(false);
			expect(await docker.listContainers(`${RUN_LABEL}=${suffix}`)).toEqual([
				{
					name,
					// Docker adds the image's own labels.
					labels: expect.objectContaining({ [RUN_LABEL]: suffix }),
					running: false,
					createdAt: expect.any(Date),
				},
			]);
			await docker.removeContainer(name);
		},
		MINUTE,
	);

	test.runIf(run)("knows which images it has", async () => {
		expect(await subject.docker.hasImage(subject.image)).toBe(true);
		expect(await subject.docker.hasImage(MISSING_IMAGE)).toBe(false);
	});

	test.runIf(run)(
		"refuses a container of a name in use with 409",
		async () => {
			const { docker } = subject;
			const name = fresh("in-use");
			const script = { output: "", exitCode: 0 };
			await docker.runContainer(name, subject.container(name, script));

			await expect(
				docker.runContainer(name, subject.container(name, script)),
			).rejects.toMatchObject({ name: "ContainerEngineError", status: 409 });
			await docker.removeContainer(name);
		},
		MINUTE,
	);

	test.runIf(run)(
		"refuses a container of an image it does not have with 404, and creates none",
		async () => {
			const { docker } = subject;
			const name = fresh("no-image");
			const settings = subject.container(name, { output: "", exitCode: 0 });

			await expect(
				docker.runContainer(name, { ...settings, image: MISSING_IMAGE }),
			).rejects.toMatchObject({ name: "ContainerEngineError", status: 404 });
			expect(await docker.isRunning(name)).toBeUndefined();
		},
		MINUTE,
	);

	test.runIf(run)(
		"runs commands in a running container, stops it, and answers 304 to a second stop and 409 to a command once it has stopped",
		async () => {
			const { docker } = subject;
			const name = fresh("stops");
			await docker.runContainer(
				name,
				subject.container(name, { output: "ready\n" }),
			);
			const output = collect(docker.logs(name));

			expect(await docker.isRunning(name)).toBe(true);
			expect(await docker.exec(name, ["true"], EXEC_TIMEOUT_MS)).toBe(0);
			await docker.stopContainer(name, STOP_SECONDS);

			expect(await docker.waitForExit(name)).toBe(143);
			expect(await output).toBe("ready\n");
			await expect(
				docker.stopContainer(name, STOP_SECONDS),
			).rejects.toMatchObject({ name: "ContainerEngineError", status: 304 });
			await expect(
				docker.exec(name, ["true"], EXEC_TIMEOUT_MS),
			).rejects.toMatchObject({ name: "ContainerEngineError", status: 409 });
			await docker.removeContainer(name);
		},
		MINUTE,
	);

	test.runIf(run)(
		"removes a running container, which ends a wait in flight, and answers 404 for it from then on",
		async () => {
			const { docker } = subject;
			const name = fresh("removed");
			await docker.runContainer(name, subject.container(name, { output: "" }));
			const exit = docker.waitForExit(name);

			await docker.removeContainer(name);

			expect(await exit).toBe(137);
			expect(await docker.isRunning(name)).toBeUndefined();
			const gone = { name: "ContainerEngineError", status: 404 };
			await expect(docker.removeContainer(name)).rejects.toMatchObject(gone);
			await expect(
				docker.stopContainer(name, STOP_SECONDS),
			).rejects.toMatchObject(gone);
			await expect(docker.waitForExit(name)).rejects.toMatchObject(gone);
			await expect(collect(docker.logs(name))).rejects.toMatchObject(gone);
			await expect(
				docker.exec(name, ["true"], EXEC_TIMEOUT_MS),
			).rejects.toMatchObject(gone);
		},
		MINUTE,
	);

	test.runIf(run)(
		"keeps a volume that exists with its labels, lists volumes by label, and answers 404 for one that is gone",
		async () => {
			const { docker } = subject;
			const first = fresh("volume");
			const second = fresh("volume");
			const role = `${RUN_LABEL}.role`;
			await docker.createVolume(first, { [RUN_LABEL]: suffix, [role]: "a" });
			await docker.createVolume(first, { [RUN_LABEL]: suffix, [role]: "b" });
			await docker.createVolume(second, { [RUN_LABEL]: suffix, [role]: "b" });

			expect(
				(await docker.listVolumes(`${RUN_LABEL}=${suffix}`)).map(
					({ name }) => name,
				),
			).toEqual(expect.arrayContaining([first, second]));
			expect(await docker.listVolumes(`${role}=a`)).toEqual([
				{ name: first, labels: { [RUN_LABEL]: suffix, [role]: "a" } },
			]);
			expect(
				(await docker.listVolumes(RUN_LABEL)).map(({ name }) => name),
			).toEqual(expect.arrayContaining([first, second]));

			await docker.removeVolume(first);
			await expect(docker.removeVolume(first)).rejects.toMatchObject({
				name: "ContainerEngineError",
				status: 404,
			});
			await docker.removeVolume(second);
		},
		MINUTE,
	);

	test.runIf(run)(
		"refuses to remove a volume a container mounts with 409, also once the container has stopped",
		async () => {
			const { docker } = subject;
			const volume = fresh("mounted");
			const name = fresh("mounts");
			await docker.createVolume(volume, { [RUN_LABEL]: suffix });
			const mount: Mount = {
				type: "volume",
				source: volume,
				target: "/mounted",
				readOnly: false,
			};
			await docker.runContainer(
				name,
				subject.container(name, { output: "", exitCode: 0 }, [mount]),
			);
			await docker.waitForExit(name);

			await expect(docker.removeVolume(volume)).rejects.toMatchObject({
				name: "ContainerEngineError",
				status: 409,
			});
			await docker.removeContainer(name);
			await docker.removeVolume(volume);
		},
		MINUTE,
	);
});
