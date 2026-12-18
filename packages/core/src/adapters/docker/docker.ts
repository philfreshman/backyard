import { setTimeout as delay } from "node:timers/promises";
import type { RepoName } from "../github/github.ts";
import type {
	ContainerSettings,
	DockerApi,
	Labels,
	Mount,
} from "./docker-api.ts";
import {
	type ContainerEngine,
	ContainerEngineError,
	type JobContainer,
	type JobImages,
	type JobSpec,
} from "./engine.ts";

export interface DockerEngineOptions {
	/** Docker's API: `dockerodeApi` for the Docker tool of the Mac. */
	docker: DockerApi;
	/** Default: the job image Backyard pins, `JOB_IMAGE`. */
	jobImage?: string;
	/** Default: the Docker-in-Docker image Backyard pins, `DIND_IMAGE`. */
	dindImage?: string;
	/**
	 * The Mac folder with the action archives, which only the app writes.
	 * Mounted read-only at `~/.cache/actions` in every job container; not
	 * mounted when unset.
	 */
	actionArchivesFolder?: string;
	/**
	 * How long a job's Docker-in-Docker gets to answer before the job is given
	 * up. Default 30 s, as in the milestone 2 spike.
	 */
	dindTimeoutMs?: number;
}

/**
 * The job image, published from `images/runner/` (tag scheme: "Versions and
 * releases" in docs/releases-and-tooling.md).
 */
export const JOB_IMAGE = "ghcr.io/philfreshman/backyard-runner:2.339.1-8";

/** The rootless Docker-in-Docker image, published from `images/dind-rootless/`. */
const DIND_IMAGE = "ghcr.io/philfreshman/backyard-dind-rootless:29.10.1-1";

/** How long `isReachable` waits for Docker's answer. */
const PING_TIMEOUT_MS = 5_000;

/**
 * Output lines longer than this many characters come in pieces. A line of
 * the runner's trace is far shorter.
 */
const MAX_LINE_LENGTH = 64 * 1024;

/** How long a stopped runner gets before SIGKILL. */
const STOP_SECONDS = 10;

/** The job image's home folder, where the runner lives. */
const RUNNER_HOME = "/home/runner";
/** The uid of the job image's `runner`, and of the rootless Docker. */
const RUNNER_UID = 1001;

// A job's own Docker, as in images/dind-rootless/smoke-test.sh.
/** A folder of the dind container that holds only its Docker's socket. */
const SOCKET_DIR = "/backyard-docker";
const DOCKER_HOST = `unix://${SOCKET_DIR}/docker.sock`;
/** Rootless Docker's own runtime folder, private to the dind container. */
const RUNTIME_DIR = "/tmp/backyard-runtime";
/** Where rootless Docker keeps its images and containers. */
const ROOTLESS_DATA = "/home/rootless/.local/share/docker";
/** How often to ask whether a job's Docker answers. */
const DIND_POLL_MS = 200;
/** How long one such question may take. */
const DIND_CHECK_MS = 5_000;
/** The volumes of a job with Docker access, each named `<job>-<role>`. */
const JOB_VOLUMES = ["work", "socket", "docker"] as const;

/**
 * Copies the runner's `externals` (the Node it runs JavaScript actions with)
 * into their volume, once per job image. A copy cut short leaves no marker,
 * so the next `prepare` copies again.
 */
const FILL_EXTERNALS =
	"test -e /externals/.backyard-filled || { cp -a /home/runner/externals/. /externals/ && touch /externals/.backyard-filled; }";

// Labels on everything Backyard creates, so it finds them after a crash.
const ROLE = "backyard.role";
/** The job container a container or volume belongs to. */
const JOB = "backyard.job";
const REPO = "backyard.repo";
const RUNNER_ID = "backyard.runner-id";

/**
 * The container engine through the Docker API, so any Docker-compatible tool
 * works: OrbStack, Docker Desktop or Colima. The containers and their
 * settings are the ones the milestone 2 spike tested (see "Docker" in
 * docs/docker.md).
 */
export class DockerEngine implements ContainerEngine {
	readonly #docker: DockerApi;
	readonly #jobImage: string;
	readonly #dindImage: string;
	readonly #actionArchivesFolder: string | undefined;
	readonly #dindTimeoutMs: number;
	/** The volume with the job image's externals, once `prepare` filled it. */
	#externals: string | undefined;

	constructor(options: DockerEngineOptions) {
		this.#docker = options.docker;
		this.#jobImage = options.jobImage ?? JOB_IMAGE;
		this.#dindImage = options.dindImage ?? DIND_IMAGE;
		this.#actionArchivesFolder = options.actionArchivesFolder;
		this.#dindTimeoutMs = options.dindTimeoutMs ?? 30_000;
	}

	get images(): JobImages {
		return { job: this.#jobImage, dind: this.#dindImage };
	}

	async isReachable(): Promise<boolean> {
		return this.#docker.ping(PING_TIMEOUT_MS).then(
			() => true,
			() => false,
		);
	}

	async prepare(): Promise<void> {
		await this.#ensureImage(this.#jobImage);
		await this.#ensureImage(this.#dindImage);
		const externals = externalsVolume(this.#jobImage);
		await this.#docker.createVolume(externals, { [ROLE]: "externals" });
		await this.#runHelper(`${externals}-fill`, {
			image: this.#jobImage,
			user: "root",
			entrypoint: ["sh", "-c"],
			command: [FILL_EXTERNALS],
			env: {},
			labels: { [ROLE]: "helper" },
			mounts: [volume(externals, "/externals")],
			network: "none",
			privileged: false,
		});
		this.#externals = externals;
		await this.#removeOldExternals(externals);
	}

	async startJob(job: JobSpec): Promise<void> {
		// Checked first, because a failed start removes everything of the name.
		if ((await this.#docker.isRunning(job.name)) !== undefined) {
			throw new ContainerEngineError(`${job.name} exists already`, 409);
		}
		await this.#docker.createVolume(cacheVolume(job.repo), {
			[ROLE]: "cache",
			[REPO]: job.repo,
		});
		try {
			if (job.dockerAccess) await this.#startDind(job.name);
			await this.#docker.runContainer(job.name, this.#jobContainer(job));
		} catch (error) {
			await this.removeJob(job.name).catch(() => undefined);
			throw error;
		}
	}

	async waitForExit(name: string): Promise<number> {
		return this.#docker.waitForExit(name);
	}

	async *output(name: string): AsyncIterable<string> {
		yield* lines(this.#docker.logs(name));
	}

	async stopJob(name: string): Promise<void> {
		await this.#docker
			.stopContainer(name, STOP_SECONDS)
			.catch(ignore(304, 404));
	}

	async removeJob(name: string): Promise<void> {
		// The job container first: it uses the dind's network and volumes.
		await this.#removeAll(`Removing ${name}`, [
			() => this.#docker.removeContainer(name),
			() => this.#docker.removeContainer(`${name}-dind`),
			...JOB_VOLUMES.map(
				(role) => () => this.#docker.removeVolume(`${name}-${role}`),
			),
		]);
	}

	async clearCache(repo: RepoName): Promise<void> {
		await this.#docker.removeVolume(cacheVolume(repo)).catch(ignore(404));
	}

	async listJobs(): Promise<JobContainer[]> {
		const containers = await this.#docker.listContainers(`${ROLE}=job`);
		return containers.map(({ labels, running, createdAt }) => ({
			name: labels[JOB] ?? "",
			repo: labels[REPO] ?? "",
			runnerId: Number(labels[RUNNER_ID]),
			running,
			createdAt,
		}));
	}

	async removeLeftovers(): Promise<string[]> {
		const containers = await this.#docker.listContainers(ROLE);
		const jobs = containers.filter(({ labels }) => labels[ROLE] === "job");
		const running = new Set(
			jobs.filter((job) => job.running).map(({ labels }) => labels[JOB]),
		);
		const left = ({ labels }: { labels: Labels }) => !running.has(labels[JOB]);
		const volumes = await this.#docker.listVolumes(JOB);
		const names = (items: Array<{ name: string; labels: Labels }>) =>
			items.filter(left).map(({ name }) => name);
		await this.#removeAll("Removing leftovers", [
			...names(containers).map(
				(name) => () => this.#docker.removeContainer(name),
			),
			...names(volumes).map((name) => () => this.#docker.removeVolume(name)),
		]);
		return jobs.filter(left).map(({ labels }) => labels[JOB] ?? "");
	}

	/**
	 * Runs every removal, even after one failed; what is gone already is no
	 * failure. Then throws one error that names every failure.
	 */
	async #removeAll(
		what: string,
		removals: Array<() => Promise<void>>,
	): Promise<void> {
		const failures: string[] = [];
		for (const remove of removals) {
			await remove()
				.catch(ignore(404))
				.catch((error: Error) => failures.push(error.message));
		}
		if (failures.length > 0) {
			throw new ContainerEngineError(`${what}: ${failures.join("; ")}`, 0);
		}
	}

	async #ensureImage(reference: string): Promise<void> {
		if (!(await this.#docker.hasImage(reference))) {
			await this.#docker.pullImage(reference);
		}
	}

	/**
	 * The job's own rootless Docker: its volumes, owned by the uid its Docker
	 * and the runner run as, then the dind container, until its Docker
	 * answers.
	 */
	async #startDind(job: string): Promise<void> {
		const externals = this.#externals;
		if (!externals) {
			throw new ContainerEngineError(
				"A job with Docker access needs the runner's externals: call prepare first",
				0,
			);
		}
		const owned = { [JOB]: job };
		for (const role of JOB_VOLUMES) {
			await this.#docker.createVolume(`${job}-${role}`, {
				[ROLE]: role,
				...owned,
			});
		}
		await this.#runHelper(`${job}-setup`, {
			image: this.#jobImage,
			user: "root",
			entrypoint: ["chown"],
			command: [
				`${RUNNER_UID}:${RUNNER_UID}`,
				...JOB_VOLUMES.map((role) => `/volumes/${role}`),
			],
			env: {},
			labels: { [ROLE]: "helper", ...owned },
			mounts: JOB_VOLUMES.map((role) =>
				volume(`${job}-${role}`, `/volumes/${role}`),
			),
			network: "none",
			privileged: false,
		});
		const dind = `${job}-dind`;
		await this.#docker.runContainer(dind, {
			image: this.#dindImage,
			// The image's entrypoint runs this, so rootless Docker listens on
			// the socket in the shared folder, for the job container, and on
			// /run/docker.sock, which the runner mounts into `container:` jobs.
			command: [
				"dockerd-entrypoint.sh",
				"dockerd",
				`--host=${DOCKER_HOST}`,
				"--host=unix:///run/docker.sock",
			],
			env: { XDG_RUNTIME_DIR: RUNTIME_DIR },
			labels: { [ROLE]: "dind", ...owned },
			mounts: [
				volume(`${job}-socket`, SOCKET_DIR),
				volume(`${job}-docker`, ROOTLESS_DATA),
				volume(`${job}-work`, `${RUNNER_HOME}/_work`),
				volume(externals, `${RUNNER_HOME}/externals`, true),
			],
			// Rootless Docker needs it; a container in it is privileged only
			// inside its user namespace (see "Security" in docs/security.md).
			privileged: true,
		});
		await this.#waitForDocker(dind);
	}

	/**
	 * Until the dind container's Docker answers; fails once the dind
	 * container has exited or the time is up.
	 */
	async #waitForDocker(dind: string): Promise<void> {
		const deadline = Date.now() + this.#dindTimeoutMs;
		for (;;) {
			if (!(await this.#docker.isRunning(dind))) {
				throw new ContainerEngineError(
					`${dind} exited before its Docker answered`,
					0,
				);
			}
			if (await this.#dockerAnswers(dind)) return;
			if (Date.now() >= deadline) {
				throw new ContainerEngineError(
					`The Docker of ${dind} did not answer within ${this.#dindTimeoutMs / 1000} s`,
					0,
				);
			}
			await delay(DIND_POLL_MS);
		}
	}

	/** Whether the dind's Docker answers on the socket the job will use. */
	async #dockerAnswers(dind: string): Promise<boolean> {
		const check = ["docker", "--host", DOCKER_HOST, "info"];
		const code = await this.#docker
			.exec(dind, check, DIND_CHECK_MS)
			.catch(() => undefined);
		return code === 0;
	}

	/**
	 * The externals of older job images. A job started before the update may
	 * still use one: Docker refuses to remove it, and the next `prepare`
	 * tries again.
	 */
	async #removeOldExternals(current: string): Promise<void> {
		const all = await this.#docker.listVolumes(`${ROLE}=externals`);
		for (const { name } of all.filter((each) => each.name !== current)) {
			await this.#docker.removeVolume(name).catch(ignore(404, 409));
		}
	}

	/**
	 * Runs a short-lived container to its end, then removes it. A failed
	 * start leaves the created container behind, so it is removed on any
	 * failure, and the failure is what this throws.
	 */
	async #runHelper(name: string, settings: ContainerSettings): Promise<void> {
		try {
			await this.#docker.runContainer(name, settings);
			const code = await this.#docker.waitForExit(name);
			if (code !== 0) {
				throw new ContainerEngineError(`${name} exited with code ${code}`, 0);
			}
		} catch (error) {
			await this.#docker.removeContainer(name).catch(() => undefined);
			throw error;
		}
		await this.#docker.removeContainer(name);
	}

	#jobContainer(job: JobSpec): ContainerSettings {
		const labels: Labels = {
			[ROLE]: "job",
			[JOB]: job.name,
			[REPO]: job.repo,
			[RUNNER_ID]: String(job.runnerId),
		};
		const mounts = [volume(cacheVolume(job.repo), `${RUNNER_HOME}/.cache`)];
		if (this.#actionArchivesFolder) {
			mounts.push(
				bind(this.#actionArchivesFolder, `${RUNNER_HOME}/.cache/actions`, true),
			);
		}
		mounts.push(bind(job.diagFolder, `${RUNNER_HOME}/_diag`));
		const settings: ContainerSettings = {
			image: this.#jobImage,
			user: "runner",
			command: ["./run.sh"],
			env: { ACTIONS_RUNNER_INPUT_JITCONFIG: job.encodedJitConfig },
			labels,
			mounts,
			privileged: false,
		};
		if (!job.dockerAccess) return settings;
		// Its Docker's socket, and nothing else of the dind container; the
		// work folder, at the path the runner hands its Docker; and the dind
		// container's network, so a service's port is on localhost.
		settings.env.DOCKER_HOST = DOCKER_HOST;
		mounts.push(
			volume(`${job.name}-socket`, SOCKET_DIR),
			volume(`${job.name}-work`, `${RUNNER_HOME}/_work`),
		);
		settings.network = `container:${job.name}-dind`;
		return settings;
	}
}

/** The repo's cache volume, such as `backyard-cache-me.app` for `me/app`. */
function cacheVolume(repo: RepoName): string {
	// GitHub compares names without case; an owner name has no dot.
	return `backyard-cache-${repo.toLowerCase().replace("/", ".")}`;
}

/**
 * The volume with the runner's `externals` of a job image, named after the
 * image: a published tag never changes, so neither do its externals.
 */
function externalsVolume(jobImage: string): string {
	const image = jobImage.replace(/^.*\//, "").replace(/[^\w.-]/g, "-");
	return `backyard-externals-${image}`;
}

/**
 * Splits text that comes in pieces into lines, without their `\r\n`, and a
 * line longer than `MAX_LINE_LENGTH` into pieces as it comes, so a job
 * cannot make the app hold a line as large as it likes.
 */
async function* lines(chunks: AsyncIterable<string>): AsyncGenerator<string> {
	let partial = "";
	for await (const chunk of chunks) {
		const complete = (partial + chunk).split("\n");
		partial = complete.pop() ?? "";
		for (const line of complete) yield* pieces(line.replace(/\r$/, ""));
		while (partial.length > MAX_LINE_LENGTH) {
			yield partial.slice(0, MAX_LINE_LENGTH);
			partial = partial.slice(MAX_LINE_LENGTH);
		}
	}
	if (partial) yield partial;
}

function* pieces(line: string): Generator<string> {
	if (line === "") yield "";
	for (let start = 0; start < line.length; start += MAX_LINE_LENGTH) {
		yield line.slice(start, start + MAX_LINE_LENGTH);
	}
}

/** For `.catch`: answers undefined for an error with one of these statuses. */
function ignore(...statuses: number[]) {
	return (error: unknown): undefined => {
		if (
			error instanceof ContainerEngineError &&
			statuses.includes(error.status)
		) {
			return undefined;
		}
		throw error;
	};
}

function volume(source: string, target: string, readOnly = false): Mount {
	return { type: "volume", source, target, readOnly };
}

function bind(source: string, target: string, readOnly = false): Mount {
	return { type: "bind", source, target, readOnly };
}
