import type { RepoName } from "../github/github.ts";

/**
 * All of Backyard's contact with the container engine: one fresh container
 * per job, and for a repo with Docker access a rootless Docker-in-Docker
 * container next to it (see "One fresh container per job" in
 * docs/job-flow.md and "Docker" in docs/docker.md). The app gets one passed
 * in, so tests use `FakeContainerEngine`. It is kept small so that another
 * engine, such as Apple `container`, can be added later; `DockerEngine` talks
 * to any Docker-compatible tool through the Docker API.
 *
 * A job container is known by its name, which is also its one-time runner's
 * name, so the runner GitHub names for a job tells which container runs it.
 * Every method but `isReachable` throws a `ContainerEngineError` when the
 * engine refuses or cannot be reached.
 */
export interface ContainerEngine {
	/** The images jobs start from, as the window shows them. */
	readonly images: JobImages;
	/**
	 * Whether the engine answers within a few seconds. The app takes every
	 * gate offline while it does not. Never throws.
	 */
	isReachable(): Promise<boolean>;
	/**
	 * Gets what jobs need before the first one starts: pulls the job image and
	 * the Docker-in-Docker image if they are missing, and fills the volume
	 * with the job image's runner `externals`, which a job with Docker access
	 * needs. Pulling is slow, so the app calls this when it starts and when
	 * the engine comes back, not while a job waits.
	 */
	prepare(): Promise<void>;
	/**
	 * Starts a job container from a one-time runner registration. For a repo
	 * with Docker access it first starts the job's own Docker-in-Docker, and
	 * starts the job container only once that Docker answers. When any step
	 * fails, it removes what it created and throws; deleting the registration
	 * is up to the caller.
	 */
	startJob(job: JobSpec): Promise<void>;
	/** Waits until the job container has exited, and answers its exit code. */
	waitForExit(name: string): Promise<number>;
	/**
	 * The job container's output, line by line: the runner's own trace, which
	 * names each step as it starts and each result. It follows the container
	 * until it stops, then ends. The job can write here too, so a line longer
	 * than 64 KB comes in pieces.
	 */
	output(name: string): AsyncIterable<string>;
	/**
	 * Stops a job container: SIGTERM, then SIGKILL after a few seconds. A
	 * container that has stopped already or is gone is no error.
	 */
	stopJob(name: string): Promise<void>;
	/**
	 * Removes a job container, stopping it if it still runs, and with it its
	 * Docker-in-Docker container and the job's volumes. What is gone already
	 * is no error. The repo's cache volume stays.
	 */
	removeJob(name: string): Promise<void>;
	/** Backyard's job containers, running or not. */
	listJobs(): Promise<JobContainer[]>;
	/**
	 * Cleans up after a crash or a hard shutdown: removes every job container
	 * that no longer runs, and every Docker-in-Docker container and job
	 * volume whose job container no longer runs. A running job container
	 * stays: GitHub tells whether its runner still has a job. Answers the
	 * names of the job containers it removed, so the app can delete their
	 * `_diag` folders. Call it on start, before `prepare` and any `startJob`:
	 * it would also remove the helper and Docker-in-Docker containers of a
	 * `prepare` or `startJob` still under way.
	 */
	removeLeftovers(): Promise<string[]>;
	/**
	 * Removes the cache volume of `repo`, so its next job starts with an
	 * empty one. No cache is no error; one a job container of the repo
	 * mounts is refused with status 409 and stays.
	 */
	clearCache(repo: RepoName): Promise<void>;
}

/** The job image and the Docker-in-Docker image, each with its tag. */
export interface JobImages {
	job: string;
	dind: string;
}

/** What a job container is started with. */
export interface JobSpec {
	/** The container's name, and its runner's. */
	name: string;
	/** The repo the runner is registered with; its cache volume is mounted. */
	repo: RepoName;
	/** The runner's id at GitHub, kept on the container for after a restart. */
	runnerId: number;
	/** Goes into the container as `ACTIONS_RUNNER_INPUT_JITCONFIG`. */
	encodedJitConfig: string;
	/**
	 * An empty folder of the Mac, made by the caller, mounted at the runner's
	 * `_diag` folder, where the runner writes the job's log. Absolute path.
	 */
	diagFolder: string;
	/**
	 * The repo's Docker access setting. Only then does the job get a Docker:
	 * its own rootless Docker-in-Docker, never the Mac's.
	 */
	dockerAccess: boolean;
}

/** A job container as the engine lists it. */
export interface JobContainer {
	name: string;
	repo: RepoName;
	runnerId: number;
	/** It runs: its runner may still have a job. */
	running: boolean;
	createdAt: Date;
}

/** The engine refused a request or could not be reached. */
export class ContainerEngineError extends Error {
	override readonly name = "ContainerEngineError";

	constructor(
		message: string,
		/** The HTTP status of the engine's answer, or 0 when there was none. */
		readonly status: number,
	) {
		super(message);
	}
}
