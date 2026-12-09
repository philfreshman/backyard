import type { Clock } from "./clock.ts";

/** A sleep that has not ended. */
interface Sleeper {
	wakeAt: number;
	wake: () => void;
}

/**
 * A clock that moves only when the test calls `advance`, for tests of code
 * that waits. A test sees how many sleeps are under way through `sleeping`,
 * and when the next one ends through `nextWakeAt`.
 */
export class FakeClock implements Clock {
	#now: number;
	#sleepers: Sleeper[] = [];

	constructor(start = new Date("2026-12-01T10:00:00Z")) {
		this.#now = start.getTime();
	}

	/** The sleeps that have not ended. */
	get sleeping(): number {
		return this.#sleepers.length;
	}

	/** When the next sleep ends, if one is under way. */
	get nextWakeAt(): Date | undefined {
		if (this.#sleepers.length === 0) return undefined;
		return new Date(Math.min(...this.#sleepers.map(({ wakeAt }) => wakeAt)));
	}

	now(): Date {
		return new Date(this.#now);
	}

	sleep(ms: number, signal?: AbortSignal): Promise<void> {
		if (signal?.aborted) return Promise.resolve();
		return new Promise((resolve) => {
			const sleeper: Sleeper = {
				wakeAt: this.#now + ms,
				wake: () => {
					this.#sleepers = this.#sleepers.filter((each) => each !== sleeper);
					resolve();
				},
			};
			this.#sleepers.push(sleeper);
			signal?.addEventListener("abort", sleeper.wake, { once: true });
		});
	}

	/** Moves the time on by `ms` and ends the sleeps that are due, earliest first. */
	advance(ms: number): void {
		this.#now += ms;
		const due = this.#sleepers
			.filter((sleeper) => sleeper.wakeAt <= this.#now)
			.toSorted((a, b) => a.wakeAt - b.wakeAt);
		for (const sleeper of due) sleeper.wake();
	}
}
