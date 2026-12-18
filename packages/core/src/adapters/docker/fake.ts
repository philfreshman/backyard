import type { RepoName } from "../github/github.ts";
import {
	type ContainerEngine,
	ContainerEngineError,
	type JobContainer,
	type JobSpec,
} from "./engine.ts";

/** A call the fake received. */
export interface FakeEngineCall {
	method: keyof ContainerEngine;
	args: unknown[];
}

/** A job container in the fake. */
interface FakeJob {
	spec: JobSpec;
	createdAt: Date;
	/** Undefined while it runs. */
	exitCode: number | undefined;
	/** Its output so far. */
	lines: string[];
}

/** The exit code of a container stopped with SIGTERM. */
const STOPPED = 143;
/** The exit code of a container removed while it runs (SIGKILL). */
const KILLED = 137;

/**
 * A container engine in memory, for tests of the code that uses the engine.
 * A test lets a job print lines and exit, and checks what the code under
 * test did through `calls` and `jobs`. `reachable` sets what `isReachable`
 * answers, `failNext` makes a method fail, and `goAway` and `comeBack` stop
 * and start Docker itself. As with the real engine, a job with Docker access
 * starts only after a `prepare` that succeeded.
 */
export class FakeContainerEngine implements ContainerEngine {
	/** Every call but `isReachable`, which the app makes all the time. */
	readonly calls: FakeEngineCall[] = [];
	/** The job containers, by name. */
	readonly jobs = new Map<string, FakeJob>();
	/** What `isReachable` answers. */
	reachable = true;
	readonly images = { job: "backyard-runner:fake", dind: "backyard-dind:fake" };

	readonly #failures = new Map<keyof ContainerEngine, ContainerEngineError[]>();
	/** Docker has stopped: every call fails, as without an answer. */
	#away = false;
	/** A job with Docker access needs a `prepare` that succeeded first. */
	#prepared = false;

	/** Wakes everyone waiting for a change of a job. */
	readonly #waiting = new Map<string, Array<() => void>>();

	/** The job prints a line. */
	print(name: string, line: string): void {
		this.#job(name).lines.push(line);
		this.#wake(name);
	}

	/** The job's container exits with `code`. */
	exit(name: string, code: number): void {
		this.#job(name).exitCode = code;
		this.#wake(name);
	}

	/**
	 * Docker stops, as when OrbStack quits: every call fails without an
	 * answer (status 0), and the waits and outputs in flight end with that
	 * error. The jobs stay as they were; `exit` ends one while Docker is away.
	 */
	goAway(): void {
		this.#away = true;
		this.reachable = false;
		for (const name of this.#waiting.keys()) this.#wake(name);
	}

	/** Docker answers again. */
	comeBack(): void {
		this.#away = false;
		this.reachable = true;
	}

	/** Makes the next call of `method` throw `error`. */
	failNext(method: keyof ContainerEngine, error: ContainerEngineError): void {
		this.#failures.set(method, [...(this.#failures.get(method) ?? []), error]);
	}

	async isReachable(): Promise<boolean> {
		return this.reachable;
	}

	async prepare(): Promise<void> {
		this.#receive("prepare");
		this.#prepared = true;
	}

	async startJob(job: JobSpec): Promise<void> {
		this.#receive("startJob", job);
		if (this.jobs.has(job.name)) {
			throw new ContainerEngineError(`${job.name} is in use`, 409);
		}
		if (job.dockerAccess && !this.#prepared) {
			throw new ContainerEngineError(
				`${job.name} needs Docker access: call prepare first`,
				0,
			);
		}
		this.jobs.set(job.name, {
			spec: job,
			createdAt: new Date(),
			exitCode: undefined,
			lines: [],
		});
	}

	async waitForExit(name: string): Promise<number> {
		this.#receive("waitForExit", name);
		const job = this.#job(name);
		while (job.exitCode === undefined) {
			await this.#change(name);
			this.#failIfAway();
		}
		return job.exitCode;
	}

	async *output(name: string): AsyncIterable<string> {
		this.#receive("output", name);
		const job = this.#job(name);
		let next = 0;
		for (;;) {
			while (next < job.lines.length) {
				yield job.lines[next] as string;
				next += 1;
			}
			if (job.exitCode !== undefined) return;
			await this.#change(name);
			this.#failIfAway();
		}
	}

	async stopJob(name: string): Promise<void> {
		this.#receive("stopJob", name);
		const job = this.jobs.get(name);
		if (job && job.exitCode === undefined) this.exit(name, STOPPED);
	}

	async removeJob(name: string): Promise<void> {
		this.#receive("removeJob", name);
		const job = this.jobs.get(name);
		if (job && job.exitCode === undefined) this.exit(name, KILLED);
		this.jobs.delete(name);
	}

	async listJobs(): Promise<JobContainer[]> {
		this.#receive("listJobs");
		return [...this.jobs.values()].map(({ spec, createdAt, exitCode }) => ({
			name: spec.name,
			repo: spec.repo,
			runnerId: spec.runnerId,
			running: exitCode === undefined,
			createdAt,
		}));
	}

	async removeLeftovers(): Promise<string[]> {
		this.#receive("removeLeftovers");
		const ended = [...this.jobs.values()]
			.filter((job) => job.exitCode !== undefined)
			.map((job) => job.spec.name);
		for (const name of ended) this.jobs.delete(name);
		return ended;
	}

	async clearCache(repo: RepoName): Promise<void> {
		this.#receive("clearCache", repo);
		// GitHub compares names without case, and so does the volume's name.
		const mounted = [...this.jobs.values()].some(
			({ spec }) => spec.repo.toLowerCase() === repo.toLowerCase(),
		);
		if (mounted)
			throw new ContainerEngineError(`${repo}'s cache is in use`, 409);
	}

	/** Records a call, and throws the failure set for it, if any. */
	#receive(method: keyof ContainerEngine, ...args: unknown[]): void {
		this.calls.push({ method, args });
		this.#failIfAway();
		const failure = this.#failures.get(method)?.shift();
		if (failure) throw failure;
	}

	#failIfAway(): void {
		if (this.#away) {
			throw new ContainerEngineError("Docker does not answer", 0);
		}
	}

	#job(name: string): FakeJob {
		const job = this.jobs.get(name);
		if (!job) throw new ContainerEngineError(`No container ${name}`, 404);
		return job;
	}

	/** Resolves at the job's next change. */
	#change(name: string): Promise<void> {
		return new Promise((resolve) => {
			this.#waiting.set(name, [...(this.#waiting.get(name) ?? []), resolve]);
		});
	}

	#wake(name: string): void {
		const waiting = this.#waiting.get(name) ?? [];
		this.#waiting.delete(name);
		for (const resolve of waiting) resolve();
	}
}
