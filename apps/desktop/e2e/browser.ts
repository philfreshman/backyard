// The window in a normal browser, for the Playwright tests: the preload's
// own API takes the place of `window.backyard`, over a stand-in for
// Electron's IPC that reaches core in the tests' process (see
// fixtures.ts), then the window's own entry starts. Nothing in the app
// imports this file, so the built app does not hold it.
import { createBackyardApi } from "../src/preload/api.ts";
import { CALL_CHANNEL, EVENT_CHANNEL } from "../src/shared/api.ts";

type Listener = (event: unknown, ...args: unknown[]) => void;

/** The listeners of core's events, as the preload adds them. */
const eventListeners = new Set<Listener>();

window.backyardEvent = (line) => {
	for (const listener of eventListeners) listener({}, line);
};

window.backyard = createBackyardApi({
	async invoke(channel, request) {
		if (channel !== CALL_CHANNEL) throw new Error(`No handler for ${channel}`);
		return window.backyardCall(request);
	},
	on(channel, listener) {
		// Main asks the window for no screen in these tests.
		if (channel === EVENT_CHANNEL) eventListeners.add(listener);
	},
	removeListener(channel, listener) {
		if (channel === EVENT_CHANNEL) eventListeners.delete(listener);
	},
});

// Imported only now: the window reads `window.backyard` as it starts.
await import("../src/renderer/src/main.tsx");
