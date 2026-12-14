import type { ReadEvent } from "@backyard/core";
import { useSyncExternalStore } from "react";
import type { BackyardApi } from "../../shared/api.ts";

/** An event of core, with when the window got it: core's events carry no time. */
interface LoggedEvent {
	at: Date;
	event: ReadEvent;
}

/** How many events the log keeps; older ones drop off. */
const KEPT_EVENTS = 50;

/**
 * Core's events since the window opened, newest first. Core keeps no log of
 * its events, so the window keeps its own, for as long as its page lives.
 */
export class EventLog {
	#events: readonly LoggedEvent[] = [];
	readonly #listeners = new Set<() => void>();

	/** Keeps each event core sends through `api` from now on. */
	constructor(api: BackyardApi) {
		api.onEvent((event) => this.#add({ at: new Date(), event }));
	}

	#add(logged: LoggedEvent): void {
		this.#events = [logged, ...this.#events].slice(0, KEPT_EVENTS);
		for (const listener of this.#listeners) listener();
	}

	#subscribe = (listener: () => void): (() => void) => {
		this.#listeners.add(listener);
		return () => this.#listeners.delete(listener);
	};

	#snapshot = (): readonly LoggedEvent[] => this.#events;

	/** The events so far, newest first, again on each new one. */
	use(): readonly LoggedEvent[] {
		return useSyncExternalStore(this.#subscribe, this.#snapshot);
	}
}
