import {
	type GateEvent,
	type Gates,
	RUNNER_VERSION,
} from "../adapters/gates/gates.ts";
import type { RepoName } from "../adapters/github/github.ts";
import type { RepoList } from "../adapters/storage/repo-list.ts";
import type { Store } from "../adapters/storage/store.ts";
import type { Settings } from "../rules/settings.ts";

/** The adapters core works with, passed in so tests can use fakes. */
export interface CoreAdapters {
	settings: Store<Settings>;
	repos: Store<RepoList>;
	gates: Gates;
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
	/** Something went wrong that no other event reports. */
	| { type: "error"; message: string };

/**
 * Backyard's core, as the app hosts it: started once the app is ready,
 * stopped before it quits. For now it runs the gates; the job loop, which
 * polls GitHub, runs the job containers and decides from the capacity
 * rules when each gate is online, comes next and is wired in here.
 */
export class Core {
	readonly #adapters: CoreAdapters;
	/** The repos whose gate core started. */
	readonly #started = new Set<RepoName>();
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
	 * an earlier run, installs the runner program and starts the gate of
	 * every repo that is not paused. A gate that cannot start is an `error`
	 * event and keeps no other gate from starting. Throws when the leftovers
	 * cannot be stopped or the runner cannot be installed. Once `stop` was
	 * called, it ends after the step it is in.
	 */
	start(): Promise<void> {
		this.#starting = this.#start();
		return this.#starting;
	}

	/**
	 * Stops every gate core started, and resolves once all of them have
	 * ended, so GitHub shows them offline. First it waits for the step of
	 * `start` in flight, such as a gate's registration, so no step is cut
	 * off when the app quits; no step starts after it was called. A gate
	 * that cannot stop is an `error` event; its watchdog still stops it when
	 * the app ends.
	 */
	async stop(): Promise<void> {
		this.#stopping = true;
		// The host has reported a failed start already.
		await this.#starting.catch(() => undefined);
		const { gates } = this.#adapters;
		await Promise.all(
			[...this.#started].map((repo) =>
				gates
					.stop(repo)
					.catch(this.#reportError(`The gate of ${repo} could not stop`)),
			),
		);
	}

	/** Calls `listener` with every event. Answers a function that stops the calls. */
	onEvent(listener: (event: CoreEvent) => void): () => void {
		this.#listeners.add(listener);
		return () => this.#listeners.delete(listener);
	}

	async #start(): Promise<void> {
		const { gates, settings, repos } = this.#adapters;
		await this.#load(settings);
		const { repos: served } = await this.#load(repos);
		const steps = [
			() => gates.stopLeftovers(),
			() => gates.install(RUNNER_VERSION),
			...served
				.filter(({ paused }) => !paused)
				.map(
					({ name }) =>
						() =>
							this.#startGateOrReport(name),
				),
		];
		for (const step of steps) {
			if (this.#stopping) return;
			await step();
		}
	}

	/** The stored value, after reporting a file that could not be read. */
	async #load<Value>(store: Store<Value>): Promise<Value> {
		const { value, backup } = await store.load();
		if (backup !== undefined) this.#emit({ type: "unreadable-file", backup });
		return value;
	}

	/** Starts the repo's gate; a gate that cannot start is an `error` event. */
	#startGateOrReport(repo: RepoName): Promise<void> {
		return this.#startGate(repo).catch(
			this.#reportError(`The gate of ${repo} could not start`),
		);
	}

	async #startGate(repo: RepoName): Promise<void> {
		const { gates } = this.#adapters;
		await gates.add(repo);
		if (this.#stopping) return;
		// Before the start, so a stop made while the gate starts finds it.
		this.#started.add(repo);
		await gates.start(repo);
	}

	/** For `.catch`: reports the error as what failed, and goes on. */
	#reportError(failed: string) {
		return (error: unknown): void =>
			this.#emit({ type: "error", message: `${failed}: ${messageOf(error)}` });
	}

	#emit(event: CoreEvent): void {
		for (const listener of this.#listeners) listener(event);
	}
}

function messageOf(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}
