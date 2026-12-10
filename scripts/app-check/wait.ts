import { setTimeout as sleep } from "node:timers/promises";

/** A step of the check went wrong; the message says which and why. */
export class CheckFailed extends Error {}

/** Ctrl+C, or SIGTERM to the check itself. */
export class Interrupted extends Error {
	constructor() {
		super("Interrupted");
	}
}

export interface WaitOptions {
	/** What is waited for, as in "the control socket to answer". */
	what: string;
	limitMs: number;
	/** How long to pause between two tries. */
	everyMs?: number;
	/** Why waiting longer is pointless, such as the app having exited. */
	gaveUp?: () => string | undefined;
	/** Stops the wait at once with `Interrupted`. */
	signal?: AbortSignal;
}

/**
 * Tries `attempt` until it answers something other than `undefined`, and
 * answers that. Fails with `CheckFailed` when `limitMs` has passed or
 * `gaveUp` names a reason, and with `Interrupted` when `signal` aborts.
 */
export async function waitFor<T>(
	attempt: () => Promise<T | undefined> | T | undefined,
	options: WaitOptions,
): Promise<T> {
	const deadline = performance.now() + options.limitMs;
	for (;;) {
		throwIfInterrupted(options.signal);
		const result = await attempt();
		if (result !== undefined) return result;
		const reason = options.gaveUp?.();
		if (reason !== undefined) {
			throw new CheckFailed(`Stopped waiting for ${options.what}: ${reason}`);
		}
		if (performance.now() >= deadline) {
			throw new CheckFailed(
				`Waited ${options.limitMs / 1000} s for ${options.what}, in vain`,
			);
		}
		await pause(options.everyMs ?? 250, options.signal);
	}
}

/** Waits `ms`, or throws `Interrupted` as soon as `signal` aborts. */
async function pause(ms: number, signal?: AbortSignal): Promise<void> {
	try {
		await sleep(ms, undefined, { signal });
	} catch (error) {
		if (signal?.aborted) throw new Interrupted();
		throw error;
	}
}

function throwIfInterrupted(signal: AbortSignal | undefined): void {
	if (signal?.aborted) throw new Interrupted();
}
