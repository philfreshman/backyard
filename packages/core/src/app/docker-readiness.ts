import type { Clock } from "../adapters/clock/clock.ts";
import type { ContainerEngine } from "../adapters/docker/engine.ts";
import { messageOf } from "../rules/errors.ts";

/** How long after a failed `prepare` the next one is tried. */
const PREPARE_RETRY_MS = 60_000;

/** What `DockerReadiness` works with. */
interface DockerReadinessContext {
	engine: ContainerEngine;
	clock: Clock;
	/** Aborted when the app stops: every wait for Docker ends. */
	appStopping: AbortSignal;
	/**
	 * Removes the leftovers of an earlier run and adopts the job containers
	 * that still run. Throws when Docker cannot tell which they are.
	 */
	adopt(): Promise<void>;
	/** Docker became ready for jobs, or not. */
	changed(ready: boolean): void;
	reportError(message: string): void;
}

/**
 * Whether Docker is ready for jobs: it answers, the containers of an
 * earlier run were adopted once, and the job images are prepared. A
 * failed prepare is tried again a minute later, and Docker that goes away
 * has the images prepared again once it is back. Runners that Docker
 * failed wait here for the next check that finds it ready.
 */
export class DockerReadiness {
	readonly #context: DockerReadinessContext;
	/** Resolved at the next check that finds Docker ready. */
	#waiters: Array<() => void> = [];
	/** Undefined until the first check, so that one always reports. */
	#ready: boolean | undefined;
	#adopted = false;
	#prepared = false;
	#preparedFailedAt = Number.NEGATIVE_INFINITY;

	constructor(context: DockerReadinessContext) {
		this.#context = context;
		context.appStopping.addEventListener("abort", () => this.#wakeWaiters(), {
			once: true,
		});
	}

	/** Docker answers and has the job images. */
	get ready(): boolean {
		return this.#ready === true;
	}

	/**
	 * Asks whether Docker answers. On the first answer, it adopts the
	 * containers of an earlier run; then it prepares the images, before
	 * any job starts.
	 */
	async check(): Promise<void> {
		const reachable = await this.#context.engine.isReachable();
		if (!reachable) this.#prepared = false;
		if (reachable && !this.#adopted) await this.#adopt();
		if (reachable && this.#adopted && !this.#prepared) await this.#prepare();
		this.#setReady(reachable && this.#adopted && this.#prepared);
	}

	/** Resolves at the next check that finds Docker ready, or when the app stops. */
	nextReady(): Promise<void> {
		if (this.#context.appStopping.aborted) return Promise.resolve();
		return new Promise((resolve) => this.#waiters.push(resolve));
	}

	async #adopt(): Promise<void> {
		try {
			await this.#context.adopt();
			this.#adopted = true;
		} catch (error) {
			this.#context.reportError(
				`The containers of an earlier run could not be checked: ${messageOf(error)}`,
			);
		}
	}

	async #prepare(): Promise<void> {
		const now = this.#context.clock.now().getTime();
		if (now - this.#preparedFailedAt < PREPARE_RETRY_MS) return;
		try {
			await this.#context.engine.prepare();
			this.#prepared = true;
		} catch (error) {
			this.#preparedFailedAt = now;
			this.#context.reportError(
				`Docker could not get the job images: ${messageOf(error)}`,
			);
		}
	}

	#setReady(ready: boolean): void {
		if (ready !== this.#ready) {
			this.#ready = ready;
			this.#context.changed(ready);
		}
		if (ready) this.#wakeWaiters();
	}

	#wakeWaiters(): void {
		const waiters = this.#waiters;
		this.#waiters = [];
		for (const wake of waiters) wake();
	}
}
