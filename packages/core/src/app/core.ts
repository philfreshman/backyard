import { type GateEvent, RUNNER_VERSION } from "../adapters/gates/gates.ts";
import type { RepoList } from "../adapters/storage/repo-list.ts";
import type { Store } from "../adapters/storage/store.ts";
import { nextRoundDelay } from "../rules/polling.ts";
import type { Settings } from "../rules/settings.ts";
import { messageOf } from "./gate-sync.ts";
import { JobLoop, type JobLoopAdapters, type LoopEvent } from "./job-loop.ts";

/** The adapters core works with, passed in so tests can use fakes. */
export interface CoreAdapters extends JobLoopAdapters {
	settings: Store<Settings>;
	repos: Store<RepoList>;
}

/** What core reports, for the console now and the window and CLI later. */
export type CoreEvent =
	/** A gate's state changed. */
	| ({ type: "gate" } & GateEvent)
	/**
	 * A stored file could not be read, because it is broken or in an old
	 * format: core runs with the defaults, and the file was moved to `backup`.
	 */
	| { type: "unreadable-file"; backup: string }
	/** Docker, a container or a job changed, or something went wrong. */
	| LoopEvent;

/**
 * Backyard's core, as the app hosts it: started once the app is ready,
 * stopped before it quits. It runs the job loop, a round every few seconds
 * (setting), slower when GitHub's API budget runs low.
 */
export class Core {
	readonly #adapters: CoreAdapters;
	#loop: JobLoop | undefined;
	/** The rounds, which `stop` waits for. */
	#rounds: Promise<void> = Promise.resolve();
	/** Ends the sleep between two rounds when core stops. */
	readonly #wake = new AbortController();
	/** `stop` was called: no step of `start` begins any more. */
	#stopping = false;
	/** The last `start`, which `stop` waits for. */
	#starting: Promise<void> = Promise.resolve();
	readonly #listeners = new Set<(event: CoreEvent) => void>();

	constructor(adapters: CoreAdapters) {
		this.#adapters = adapters;
		adapters.gates.onEvent((event) => this.#emit({ type: "gate", ...event }));
	}

	/**
	 * Loads the settings and the repo list, stops the gates left over from
	 * an earlier run, installs the runner program and starts the job loop,
	 * whose rounds run in the background. Throws when the leftovers cannot
	 * be stopped or the runner cannot be installed. Once `stop` was called,
	 * it ends after the step it is in.
	 */
	start(): Promise<void> {
		this.#starting = this.#start();
		return this.#starting;
	}

	/**
	 * Stops the job loop and every gate it started, and resolves once all of
	 * them have ended, so GitHub shows them offline. First it waits for the
	 * step of `start` in flight, such as the runner's download, and for the
	 * round in flight, so no step is cut off when the app quits; no step
	 * starts after it was called. Job containers that run stay, and the next
	 * start adopts them. A gate that cannot stop is an `error` event; its
	 * watchdog still stops it when the app ends.
	 */
	async stop(): Promise<void> {
		this.#stopping = true;
		this.#wake.abort();
		// The host has reported a failed start already.
		await this.#starting.catch(() => undefined);
		await this.#rounds;
		await this.#loop?.stop();
	}

	/** Calls `listener` with every event. Answers a function that stops the calls. */
	onEvent(listener: (event: CoreEvent) => void): () => void {
		this.#listeners.add(listener);
		return () => this.#listeners.delete(listener);
	}

	async #start(): Promise<void> {
		const { gates, settings, repos } = this.#adapters;
		const loaded = await this.#load(settings);
		const { repos: served } = await this.#load(repos);
		for (const step of [
			() => gates.stopLeftovers(),
			() => gates.install(RUNNER_VERSION),
		]) {
			if (this.#stopping) return;
			await step();
		}
		if (this.#stopping) return;
		const loop = new JobLoop(
			this.#adapters,
			{ settings: loaded, repos: served },
			(event) => this.#emit(event),
		);
		this.#loop = loop;
		this.#rounds = this.#runRounds(loop, loaded);
	}

	/** Runs a round, sleeps as long as GitHub allows, and again, until `stop`. */
	async #runRounds(loop: JobLoop, settings: Settings): Promise<void> {
		const { github, clock } = this.#adapters;
		while (!this.#stopping) {
			await loop.round().catch((error: unknown) =>
				this.#emit({
					type: "error",
					message: `A round of the job loop failed: ${messageOf(error)}`,
				}),
			);
			const delay = nextRoundDelay({
				intervalMs: settings.github.pollSeconds * 1000,
				rateLimit: github.rateLimit(),
				retryAt: loop.retryAt,
				now: clock.now(),
			});
			await clock.sleep(delay, this.#wake.signal);
		}
	}

	/** The stored value, after reporting a file that could not be read. */
	async #load<Value>(store: Store<Value>): Promise<Value> {
		const { value, backup } = await store.load();
		if (backup !== undefined) this.#emit({ type: "unreadable-file", backup });
		return value;
	}

	#emit(event: CoreEvent): void {
		for (const listener of this.#listeners) listener(event);
	}
}
