import type { Clock } from "../adapters/clock/clock.ts";
import type { Gates } from "../adapters/gates/gates.ts";
import type { RepoName } from "../adapters/github/github.ts";

/** How long a gate that failed to start waits before the next try. */
const RETRY_MS = 60_000;

/**
 * Starts and stops the gates to match what the rules want, one change after
 * the other. It remembers what it made each gate, so it calls the gates
 * adapter only on a change, and a gate that crashed or failed to start is
 * tried again, at most once a minute.
 */
export class GateSync {
	readonly #gates: Gates;
	readonly #clock: Clock;
	readonly #reportError: (message: string) => void;
	/** The repos whose gate this started and did not stop. */
	readonly #online = new Set<RepoName>();
	/** When a gate last failed, by repo. */
	readonly #failedAt = new Map<RepoName, number>();
	/** The change in flight, which the next one waits for. */
	#work: Promise<void> = Promise.resolve();

	constructor(
		gates: Gates,
		clock: Clock,
		reportError: (message: string) => void,
	) {
		this.#gates = gates;
		this.#clock = clock;
		this.#reportError = reportError;
		gates.onEvent(({ repo, state }) => {
			if (state === "error") this.#failed(repo);
		});
	}

	/** Brings each repo's gate online or offline, as `wanted` says. */
	sync(wanted: ReadonlyMap<RepoName, boolean>): Promise<void> {
		return this.#queue(async () => {
			for (const [repo, online] of wanted) {
				if (online) await this.#bringOnline(repo);
				else await this.#takeOffline(repo);
			}
		});
	}

	/**
	 * Stops the repo's gate and removes it, registration and folder, after
	 * the change in flight. Throws what the gates adapter throws.
	 */
	remove(repo: RepoName): Promise<void> {
		return this.#queue(async () => {
			this.#online.delete(repo);
			this.#failedAt.delete(repo);
			await this.#gates.remove(repo);
		});
	}

	/** Stops every gate this started, after the change in flight. */
	stopAll(): Promise<void> {
		return this.#queue(async () => {
			await Promise.all(
				[...this.#online].map((repo) => this.#takeOffline(repo)),
			);
		});
	}

	#queue(change: () => Promise<void>): Promise<void> {
		const done = this.#work.then(change);
		// A failed change is its caller's error; the next change still runs.
		this.#work = done.catch(() => undefined);
		return done;
	}

	async #bringOnline(repo: RepoName): Promise<void> {
		if (this.#online.has(repo) || this.#waitsForRetry(repo)) return;
		// Before the start, so a stop made while the gate starts finds it.
		this.#online.add(repo);
		try {
			await this.#gates.add(repo);
			await this.#gates.start(repo);
		} catch (error) {
			this.#failed(repo);
			this.#reportError(
				`The gate of ${repo} could not start: ${messageOf(error)}`,
			);
		}
	}

	async #takeOffline(repo: RepoName): Promise<void> {
		if (!this.#online.delete(repo)) return;
		await this.#gates
			.stop(repo)
			.catch((error: unknown) =>
				this.#reportError(
					`The gate of ${repo} could not stop: ${messageOf(error)}`,
				),
			);
	}

	#failed(repo: RepoName): void {
		this.#online.delete(repo);
		this.#failedAt.set(repo, this.#clock.now().getTime());
	}

	#waitsForRetry(repo: RepoName): boolean {
		const failedAt = this.#failedAt.get(repo);
		return (
			failedAt !== undefined &&
			this.#clock.now().getTime() - failedAt < RETRY_MS
		);
	}
}

export function messageOf(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}
