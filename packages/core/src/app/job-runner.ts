import type { Clock } from "../adapters/clock/clock.ts";
import {
	type ContainerEngine,
	ContainerEngineError,
} from "../adapters/docker/engine.ts";
import {
	type GitHub,
	GitHubError,
	type RepoName,
} from "../adapters/github/github.ts";
import type { JobFolders } from "../adapters/storage/job-folders.ts";
import type {
	LogCopy,
	LogCopyResult,
} from "../adapters/storage/job-log-copy.ts";
import type { JobLogs } from "../adapters/storage/job-logs.ts";
import { messageOf } from "../rules/errors.ts";
import type { Settings } from "../rules/settings.ts";

/** How long the app waits for the runner's trace to end after the container. */
const TRACE_WAIT_MS = 5_000;
/** How long the app waits for the log copy's last look and its closing. */
const COPY_WAIT_MS = 10_000;
/** The line of the runner's trace that names the job's page. */
const JOB_ID = / Job ID ([0-9a-f-]+)$/;
const MEGABYTE = 1024 * 1024;

/** What a runner needs from the job loop. */
export interface RunnerContext {
	github: GitHub;
	engine: ContainerEngine;
	jobFolders: JobFolders;
	jobLogs: JobLogs;
	clock: Clock;
	settings: Settings;
	/** Aborted when the app stops: no step begins any more. */
	appStopping: AbortSignal;
	/**
	 * Resolves at the next round that finds Docker ready, or when the app
	 * stops: a runner waits there after Docker failed it.
	 */
	nextReadyRound(): Promise<void>;
	reportError(message: string): void;
}

/** How a runner's start went. */
export interface RunnerStart {
	/** The container runs. */
	started: boolean;
	/**
	 * A start that failed made a container Docker could not remove: it is
	 * to be tried again.
	 */
	leftover: boolean;
}

/** How the job of a runner ended. */
export interface RunnerEnd {
	/** How the log copy went, unless it never started or did not end. */
	copy: EndedCopy | undefined;
	/** Docker could not remove the container: it is to be tried again. */
	leftover: boolean;
}

/** The log copy of a job that ended. */
export interface EndedCopy {
	logPath: string;
	result: LogCopyResult;
}

/**
 * One one-time runner and its job container, from its registration until
 * the container is removed. The runner takes any waiting job of its repo,
 * so it starts without a job; the loop sets `jobId` once GitHub names the
 * runner in a job. The loop launches or adopts a runner, then follows it
 * until its job ends.
 */
export class JobRunner {
	readonly name: string;
	readonly repo: RepoName;
	/**
	 * When the poll that led to the runner's start was made, or an adopted
	 * runner's container was created. The jobs of its repo seen since then
	 * may be the one it ran, and its grace as an idle runner counts from here.
	 */
	readonly startedAt: Date;
	/** The registration at GitHub, once there is one. */
	runnerId: number | undefined;
	/** The job GitHub gave the runner, once a poll shows it. */
	jobId: number | undefined;
	/** The container runs. Before that, the runner is still being started. */
	started = false;
	/** The app stopped the container, so a job without a result was cancelled. */
	stopRequested = false;

	readonly #context: RunnerContext;
	#copy: { logPath: string; copy: LogCopy } | undefined;
	/** The start in flight, which a stop of the app waits for. */
	#starting: Promise<unknown> = Promise.resolve();
	/** The start of the log copy, which a stop of the app waits for too. */
	#copyStarting: Promise<unknown> = Promise.resolve();

	constructor(
		name: string,
		repo: RepoName,
		startedAt: Date,
		context: RunnerContext,
	) {
		this.name = name;
		this.repo = repo;
		this.startedAt = startedAt;
		this.#context = context;
	}

	/**
	 * Registers a one-time runner, makes its folder and starts its container,
	 * and answers whether the container runs. When the app stops during the
	 * start, the step in flight ends and the start is undone. When a step
	 * fails, it undoes what was done and reports the error.
	 */
	launch(dockerAccess: boolean): Promise<RunnerStart> {
		const starting = this.#launch(dockerAccess);
		this.#starting = starting;
		return starting;
	}

	/**
	 * Takes over a job container that runs since before the app started. Its
	 * log copy starts again from the job's page, which the runner keeps until
	 * the job ends.
	 */
	adopt(runnerId: number): void {
		this.runnerId = runnerId;
		this.started = true;
	}

	/**
	 * Stops the container: an idle runner beyond the waiting jobs, one that
	 * took an untrusted job, or a job whose folder grew too large. The job
	 * then ends as it would. A runner still starting is stopped once its
	 * container runs.
	 */
	async stop(): Promise<void> {
		this.stopRequested = true;
		if (this.started) await this.#stopContainer();
	}

	async #stopContainer(): Promise<void> {
		await this.#context.engine
			.stopJob(this.name)
			.catch((error: unknown) =>
				this.#context.reportError(
					`${this.name} could not be stopped: ${messageOf(error)}`,
				),
			);
	}

	/**
	 * The app stops: waits for the start in flight, which undoes itself, and
	 * for the log copy to start, then closes the copy. A container that runs
	 * stays, for the next start to adopt.
	 */
	async leave(): Promise<void> {
		await this.#starting;
		await this.#copyStarting;
		await this.#finishCopy();
	}

	async #launch(dockerAccess: boolean): Promise<RunnerStart> {
		const { github, jobFolders, engine } = this.#context;
		let containerMade = false;
		try {
			const runner = await github.createJitRunner(this.repo, this.name);
			this.runnerId = runner.runnerId;
			this.#throwIfStopping();
			const diagFolder = await jobFolders.create(this.name);
			this.#throwIfStopping();
			await engine.startJob({
				name: this.name,
				repo: this.repo,
				runnerId: runner.runnerId,
				encodedJitConfig: runner.encodedJitConfig,
				diagFolder,
				dockerAccess,
			});
			containerMade = true;
			this.#throwIfStopping();
		} catch (error) {
			const leftover = containerMade && !(await this.#remove());
			await this.#undoStart();
			if (!(error instanceof Stopping)) {
				this.#context.reportError(
					`A runner for ${this.repo} could not start: ${messageOf(error)}`,
				);
			}
			return { started: false, leftover };
		}
		this.started = true;
		if (this.stopRequested) await this.#stopContainer();
		return { started: true, leftover: false };
	}

	#throwIfStopping(): void {
		if (this.#context.appStopping.aborted) throw new Stopping();
	}

	/** Deletes the registration and the folder of a runner that did not start. */
	async #undoStart(): Promise<void> {
		await this.deleteRegistration();
		await this.#context.jobFolders.remove(this.name).catch(() => undefined);
	}

	/**
	 * Deletes the runner's registration, which GitHub keeps for a runner that
	 * never took a job. One that is gone already is no error.
	 */
	async deleteRegistration(): Promise<void> {
		if (this.runnerId === undefined) return;
		await this.#context.github
			.deleteRunner(this.repo, this.runnerId)
			.catch((error: unknown) => {
				if (error instanceof GitHubError && error.status === 404) return;
				this.#context.reportError(
					`The registration of ${this.name} could not be deleted: ${messageOf(error)}`,
				);
			});
	}

	/**
	 * Copies the job's log until the container ends, removes the container
	 * with its folder and answers how the job ended. Answers undefined when
	 * the app stops first: the container stays, for the next start to adopt.
	 */
	follow(): Promise<RunnerEnd | undefined> {
		const copyStarting = this.#startCopy();
		this.#copyStarting = copyStarting;
		return this.#follow(copyStarting);
	}

	async #follow(
		copyStarting: Promise<{ trace: Promise<void> }>,
	): Promise<RunnerEnd | undefined> {
		const { trace } = await copyStarting;
		if (!(await this.#waitForExit())) return undefined;
		await withinTime(trace, TRACE_WAIT_MS, this.#context.clock);
		const copy = await this.#finishCopy();
		return { copy, leftover: !(await this.#remove()) };
	}

	/**
	 * Starts the log copy, and reads the runner's trace for the job's page.
	 * Answers the reading of the trace, which ends with the container.
	 */
	async #startCopy(): Promise<{ trace: Promise<void> }> {
		const { jobLogs, jobFolders, settings } = this.#context;
		try {
			const logPath = await jobLogs.logFile(this.name);
			const copy = jobFolders.copyLog(this.name, logPath, {
				maxBytes: settings.logs.maxCopyMegabytes * MEGABYTE,
			});
			this.#copy = { logPath, copy };
			return { trace: this.#readTrace(copy) };
		} catch (error) {
			this.#context.reportError(
				`The log of ${this.name} cannot be copied: ${messageOf(error)}`,
			);
			return { trace: Promise.resolve() };
		}
	}

	/** Passes the job's page, which the trace names, on to the copy. */
	async #readTrace(copy: LogCopy): Promise<void> {
		while (!this.#context.appStopping.aborted) {
			try {
				for await (const line of this.#context.engine.output(this.name)) {
					const record = JOB_ID.exec(line)?.[1];
					if (record !== undefined) copy.setJobRecord(record);
				}
				return;
			} catch (error) {
				if (isGone(error)) return;
				await this.#context.nextReadyRound();
			}
		}
	}

	/**
	 * Waits until the container has exited. While Docker is away, it waits
	 * for Docker to come back and asks again. Answers false when the app
	 * stops first.
	 */
	async #waitForExit(): Promise<boolean> {
		while (!this.#context.appStopping.aborted) {
			try {
				await this.#context.engine.waitForExit(this.name);
				return true;
			} catch (error) {
				if (isGone(error)) return true;
				await this.#context.nextReadyRound();
			}
		}
		return false;
	}

	/** Ends the log copy once, and answers how it went. */
	async #finishCopy(): Promise<EndedCopy | undefined> {
		const running = this.#copy;
		this.#copy = undefined;
		if (running === undefined) return undefined;
		const result = await withinTime(
			running.copy.finish(),
			COPY_WAIT_MS,
			this.#context.clock,
		);
		if (result === undefined) {
			this.#context.reportError(`The log copy of ${this.name} did not end`);
			return undefined;
		}
		if (result.error !== undefined) {
			this.#context.reportError(
				`The log copy of ${this.name} failed: ${result.error}`,
			);
		}
		return { logPath: running.logPath, result };
	}

	/**
	 * Removes the container and the job's folder, and answers whether the
	 * container is gone.
	 */
	async #remove(): Promise<boolean> {
		const { engine, jobFolders } = this.#context;
		const removed = await engine.removeJob(this.name).then(
			() => true,
			() => false,
		);
		await jobFolders
			.remove(this.name)
			.catch((error: unknown) =>
				this.#context.reportError(
					`The folder of ${this.name} could not be deleted: ${messageOf(error)}`,
				),
			);
		return removed;
	}
}

/** The app stopped during a runner's start. */
class Stopping extends Error {}

/** The container is gone, so it has ended. */
function isGone(error: unknown): boolean {
	return error instanceof ContainerEngineError && error.status === 404;
}

/** What `promise` answers within `ms`, or undefined after that. */
async function withinTime<T>(
	promise: Promise<T>,
	ms: number,
	clock: Clock,
): Promise<T | undefined> {
	const timer = new AbortController();
	try {
		return await Promise.race([
			promise,
			clock.sleep(ms, timer.signal).then(() => undefined),
		]);
	} finally {
		timer.abort();
	}
}
