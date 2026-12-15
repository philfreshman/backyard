import type { RepoName } from "../github/github.ts";
import { type GateEvent, GateError, type Gates } from "./gates.ts";

/** A call the fake received. */
export interface FakeGatesCall {
	method: keyof Gates;
	args: unknown[];
}

/**
 * Gates in memory, for tests of the code that uses the gates adapter. A
 * started gate comes online at once, or with `comeOnline` while
 * `holdStarts` is set; `crash` ends it with an error, and `failNext` makes a
 * method fail. A test checks what the code under test did
 * through `calls`, `installed`, `added` and `running`.
 */
export class FakeGates implements Gates {
	/** Every call but `onEvent`, in order. */
	readonly calls: FakeGatesCall[] = [];
	/** The repos whose gate is registered. */
	readonly added = new Set<RepoName>();
	/** The repos whose gate runs. */
	readonly running = new Set<RepoName>();

	/** The runner version `install` was given. */
	installed: string | undefined;
	/** A started gate stays `starting` until `comeOnline`. */
	holdStarts = false;

	readonly #listeners = new Set<(event: GateEvent) => void>();
	readonly #failures = new Map<keyof Gates, GateError[]>();

	/** The repo's gate, held while starting, comes online. */
	comeOnline(repo: RepoName): void {
		this.#emit({ repo, state: "online" });
	}

	/** The repo's gate ends without the app asking it to. */
	crash(repo: RepoName, message: string): void {
		this.running.delete(repo);
		this.#emit({ repo, state: "error", message });
	}

	/** Makes the next call of `method` throw `error`. */
	failNext(method: keyof Gates, error: GateError): void {
		this.#failures.set(method, [...(this.#failures.get(method) ?? []), error]);
	}

	async install(version: string): Promise<void> {
		this.#receive("install", version);
		this.installed = version;
	}

	async add(repo: RepoName): Promise<void> {
		this.#receive("add", repo);
		if (!this.installed) {
			throw new GateError("The runner program is not installed yet");
		}
		this.added.add(repo);
	}

	async start(repo: RepoName): Promise<void> {
		this.#receive("start", repo);
		if (!this.added.has(repo)) throw new GateError(`${repo} has no gate`);
		if (this.running.has(repo)) return;
		this.running.add(repo);
		this.#emit({ repo, state: "starting" });
		if (!this.holdStarts) this.#emit({ repo, state: "online" });
	}

	async stop(repo: RepoName): Promise<void> {
		this.#receive("stop", repo);
		if (!this.running.delete(repo)) return;
		this.#emit({ repo, state: "offline" });
	}

	async remove(repo: RepoName): Promise<void> {
		await this.stop(repo);
		this.#receive("remove", repo);
		this.added.delete(repo);
	}

	async stopLeftovers(): Promise<void> {
		this.#receive("stopLeftovers");
	}

	onEvent(listener: (event: GateEvent) => void): () => void {
		this.#listeners.add(listener);
		return () => this.#listeners.delete(listener);
	}

	/** Records a call, and throws the failure set for it, if any. */
	#receive(method: keyof Gates, ...args: unknown[]): void {
		this.calls.push({ method, args });
		const failure = this.#failures.get(method)?.shift();
		if (failure) throw failure;
	}

	#emit(event: GateEvent): void {
		for (const listener of this.#listeners) listener(event);
	}
}
