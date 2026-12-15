import type { Clock } from "../adapters/clock/clock.ts";
import type { Gates } from "../adapters/gates/gates.ts";
import type { RepoName } from "../adapters/github/github.ts";
import type { GateDecision, GateOfflineReason } from "../rules/gate.ts";

/** How long a gate that failed to start waits before the next try. */
const RETRY_MS = 60_000;

/**
 * Why a gate is not online: the reason the rules last took it offline for,
 * while it has not been online since, or `not-online` when it has not come
 * online for another reason, such as a start that failed or the app having
 * just started.
 */
export type GateDown = GateOfflineReason | "not-online";

/**
 * Starts and stops the gates to match what the rules want, one change after
 * the other. It remembers what it made each gate, so it calls the gates
 * adapter only on a change, and a gate that crashed or failed to start is
 * tried again, at most once a minute. It also remembers why each gate is not
 * online.
 */
export class GateSync {
	readonly #gates: Gates;
	readonly #clock: Clock;
	readonly #reportError: (message: string) => void;
	/** The repos whose gate this started and did not stop. */
	readonly #online = new Set<RepoName>();
	/** When a gate last failed, by repo. */
	readonly #failedAt = new Map<RepoName, number>();
	/** The repos whose gate's last event said it is online. */
	readonly #seenOnline = new Set<RepoName>();
	/** Why each gate that is not online went down. */
	readonly #down = new Map<RepoName, GateDown>();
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
			if (state === "online") {
				this.#seenOnline.add(repo);
				this.#down.delete(repo);
				return;
			}
			this.#seenOnline.delete(repo);
			if (state === "error") this.#failed(repo);
		});
	}

	/**
	 * Why the repo's gate is not online, or `undefined` while it is. A gate
	 * the rules want online again keeps the reason it went offline for until
	 * it is online.
	 */
	whyDown(repo: RepoName): GateDown | undefined {
		if (this.#seenOnline.has(repo)) return undefined;
		return this.#down.get(repo) ?? "not-online";
	}

	/** Brings each repo's gate online or offline, as `wanted` says. */
	sync(wanted: ReadonlyMap<RepoName, GateDecision>): Promise<void> {
		for (const [repo, decision] of wanted) {
			if (!decision.online) this.#down.set(repo, decision.reason);
		}
		return this.#queue(async () => {
			for (const [repo, decision] of wanted) {
				if (decision.online) await this.#bringOnline(repo);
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
			this.#down.delete(repo);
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
		this.#down.set(repo, "not-online");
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
