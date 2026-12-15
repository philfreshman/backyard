/**
 * The Docker adapter against a real Docker, with the pinned Docker-in-Docker
 * image and an image built on the pinned job image whose `run.sh` only
 * reports what the job can reach. Both images are published for arm64 only.
 *
 * Opt-in, so the pre-commit hook never starts containers on the Mac. CI runs
 * it on a GitHub-hosted arm64 runner (the `docker` job in ci.yml):
 *
 *   BACKYARD_DOCKER_TESTS=1 bun run test packages/core/src/adapters/docker/docker.integration.test.ts
 *
 * Run it only on a Docker that Backyard does not use, never on the Mac: it
 * removes the ended jobs and the other externals volumes that Backyard left
 * there, and leaves its own cache and externals volumes behind.
 */
import {
	chmod,
	mkdir,
	mkdtemp,
	readFile,
	rm,
	writeFile,
} from "node:fs/promises";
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
import { DockerEngine, JOB_IMAGE } from "./docker.ts";
import { dockerodeApi } from "./dockerode.ts";
import type { JobSpec } from "./engine.ts";

const enabled = process.env.BACKYARD_DOCKER_TESTS === "1";
const connection = { socketPath: "/var/run/docker.sock" };
const TEST_IMAGE = "backyard-runner-test:local";
const REPO = "backyard-tests/integration";
const MINUTE = 60_000;

/** Stands in for the runner: shows what the job can reach, then exits with 3. */
const RUN_SH = `#!/bin/sh
echo "uid=$(id -u) config=$ACTIONS_RUNNER_INPUT_JITCONFIG docker_host=\${DOCKER_HOST:-none}"
echo "on stderr" >&2
touch /home/runner/.cache/written && echo "cache writable"
echo "the job's log" > /home/runner/_diag/job.log
if [ -n "$DOCKER_HOST" ] && docker info >/dev/null; then echo "docker answers"; fi
exit 3
`;

const DOCKERFILE = `FROM ${JOB_IMAGE}
COPY --chown=runner:runner run.sh /home/runner/run.sh
`;

const raw = new Docker(connection);
const suffix = Math.random().toString(36).slice(2, 8);
const names: string[] = [];
let folder = "";

async function build(): Promise<void> {
	await raw
		.pull(JOB_IMAGE)
		.then(
			(stream) =>
				new Promise((resolve, reject) =>
					raw.modem.followProgress(stream, (error, output) =>
						error ? reject(error) : resolve(output),
					),
				),
		);
	const context = await mkdtemp(join(tmpdir(), "backyard-image-"));
	await writeFile(join(context, "Dockerfile"), DOCKERFILE);
	await writeFile(join(context, "run.sh"), RUN_SH, { mode: 0o755 });
	const stream = await raw.buildImage(
		{ context, src: ["Dockerfile", "run.sh"] },
		{ t: TEST_IMAGE },
	);
	const events = await new Promise<Array<{ error?: string }>>(
		(resolve, reject) =>
			raw.modem.followProgress(stream, (error, output) =>
				error ? reject(error) : resolve(output),
			),
	);
	await rm(context, { recursive: true });
	const failed = events.find((event) => event.error);
	if (failed) throw new Error(failed.error);
}

/** A job of a fresh name, with a _diag folder the runner (uid 1001) may write. */
async function job(overrides: Partial<JobSpec> = {}): Promise<JobSpec> {
	const name = `backyard-test-${names.length}-${suffix}`;
	names.push(name);
	const diagFolder = join(folder, name);
	await mkdir(diagFolder);
	await chmod(diagFolder, 0o777);
	return {
		name,
		repo: REPO,
		runnerId: names.length,
		encodedJitConfig: "not-a-real-config",
		diagFolder,
		dockerAccess: false,
		...overrides,
	};
}

async function collect(lines: AsyncIterable<string>): Promise<string[]> {
	const all: string[] = [];
	for await (const line of lines) all.push(line);
	return all;
}

/** What Docker has of a job, by name. */
async function leftOf(name: string) {
	const filters = { label: [`backyard.job=${name}`] };
	const containers = await raw.listContainers({ all: true, filters });
	const { Volumes } = await raw.listVolumes({ filters });
	return {
		containers: containers.map((each) => each.Names[0]),
		volumes: (Volumes ?? []).map((each) => each.Name),
	};
}

/**
 * Until Docker lists the job as ended. Docker answers a wait as the container
 * stops, and may list it as running for a moment longer; a job that ended
 * while the app was away is listed as ended.
 */
async function listedAsEnded(engine: DockerEngine, spec: JobSpec) {
	await vi.waitFor(async () =>
		expect(await engine.listJobs()).toContainEqual(
			expect.objectContaining({ name: spec.name, repo: REPO, running: false }),
		),
	);
}

describe.skipIf(!enabled)("DockerEngine with a real Docker", () => {
	const engine = new DockerEngine({
		docker: dockerodeApi(connection),
		jobImage: TEST_IMAGE,
	});

	beforeAll(async () => {
		folder = await mkdtemp(join(tmpdir(), "backyard-jobs-"));
		await build();
	}, 15 * MINUTE);

	afterAll(async () => {
		for (const name of names) {
			await engine.removeJob(name).catch(() => undefined);
		}
		await rm(folder, { recursive: true, force: true });
	}, MINUTE);

	test("answers whether Docker is reachable", async () => {
		expect(await engine.isReachable()).toBe(true);
		const nowhere = dockerodeApi({
			socketPath: join(tmpdir(), "no-docker-here.sock"),
		});
		expect(await new DockerEngine({ docker: nowhere }).isReachable()).toBe(
			false,
		);
	});

	test(
		"prepares the images and one externals volume",
		async () => {
			await engine.prepare();
			await engine.prepare();

			const { Volumes } = await raw.listVolumes({
				filters: { label: ["backyard.role=externals"] },
			});
			expect((Volumes ?? []).map((each) => each.Name)).toEqual([
				"backyard-externals-backyard-runner-test-local",
			]);
		},
		10 * MINUTE,
	);

	test(
		"runs a job with only its cache and _diag folder from the Mac",
		async () => {
			const spec = await job();
			await engine.startJob(spec);

			const output = collect(engine.output(spec.name));
			expect(await engine.waitForExit(spec.name)).toBe(3);
			expect(await output).toEqual(
				expect.arrayContaining([
					"uid=1001 config=not-a-real-config docker_host=none",
					"on stderr",
					"cache writable",
				]),
			);
			expect(await readFile(join(spec.diagFolder, "job.log"), "utf8")).toBe(
				"the job's log\n",
			);
			const info = await raw.getContainer(spec.name).inspect();
			expect(info.HostConfig.Privileged).toBe(false);
			expect(info.Mounts.map((mount) => mount.Destination).sort()).toEqual([
				"/home/runner/.cache",
				"/home/runner/_diag",
			]);
			await listedAsEnded(engine, spec);

			await engine.removeJob(spec.name);
			expect(await leftOf(spec.name)).toEqual({ containers: [], volumes: [] });
		},
		2 * MINUTE,
	);

	test(
		"gives a job with Docker access its own Docker, and removes it after",
		async () => {
			const spec = await job({ dockerAccess: true });
			await engine.startJob(spec);

			const output = collect(engine.output(spec.name));
			expect(await engine.waitForExit(spec.name)).toBe(3);
			expect(await output).toEqual(
				expect.arrayContaining([
					"uid=1001 config=not-a-real-config docker_host=unix:///backyard-docker/docker.sock",
					"docker answers",
				]),
			);
			const info = await raw.getContainer(spec.name).inspect();
			expect(info.HostConfig.Privileged).toBe(false);
			expect(info.Mounts.map((mount) => mount.Destination).sort()).toEqual([
				"/backyard-docker",
				"/home/runner/.cache",
				"/home/runner/_diag",
				"/home/runner/_work",
			]);

			await engine.removeJob(spec.name);
			expect(await leftOf(spec.name)).toEqual({ containers: [], volumes: [] });
		},
		3 * MINUTE,
	);

	test(
		"removes what it made when the Docker-in-Docker does not start",
		async () => {
			// The job image has no dockerd, so its "Docker-in-Docker" cannot start.
			const broken = new DockerEngine({
				docker: dockerodeApi(connection),
				jobImage: TEST_IMAGE,
				dindImage: TEST_IMAGE,
			});
			await broken.prepare();
			const spec = await job({ dockerAccess: true });

			await expect(broken.startJob(spec)).rejects.toMatchObject({
				name: "ContainerEngineError",
			});
			expect(await leftOf(spec.name)).toEqual({ containers: [], volumes: [] });
		},
		2 * MINUTE,
	);

	test(
		"removes a job that ended while the app was away",
		async () => {
			const spec = await job();
			await engine.startJob(spec);
			await engine.waitForExit(spec.name);
			await listedAsEnded(engine, spec);

			expect(await engine.removeLeftovers()).toContain(spec.name);
			expect(await leftOf(spec.name)).toEqual({ containers: [], volumes: [] });
		},
		2 * MINUTE,
	);

	test(
		"clears a repo's cache volume only once no container of the repo mounts it",
		async () => {
			// A repo of its own, so no other test's job holds the volume.
			const repo = "backyard-tests/clear-cache";
			const spec = await job({ repo });
			await engine.startJob(spec);
			await engine.waitForExit(spec.name);

			await expect(engine.clearCache(repo)).rejects.toMatchObject({
				name: "ContainerEngineError",
				status: 409,
			});
			await engine.removeJob(spec.name);
			await engine.clearCache(repo);

			await expect(
				raw.getVolume("backyard-cache-backyard-tests.clear-cache").inspect(),
			).rejects.toMatchObject({ statusCode: 404 });
			await expect(engine.clearCache(repo)).resolves.toBeUndefined();
		},
		2 * MINUTE,
	);
});
