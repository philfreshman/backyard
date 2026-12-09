import { setTimeout as wait } from "node:timers/promises";

/**
 * The time and the waits of the app, passed in so that tests run on a
 * `FakeClock` instead of waiting for real.
 */
export interface Clock {
	now(): Date;
	/**
	 * Resolves after `ms`, or at once when `signal` is aborted, so a stop never
	 * waits for a sleep to end. Never rejects.
	 */
	sleep(ms: number, signal?: AbortSignal): Promise<void>;
}

/** The Mac's clock and Node's timers. */
export const systemClock: Clock = {
	now: () => new Date(),
	sleep: (ms, signal) => wait(ms, undefined, { signal }).catch(() => undefined),
};
