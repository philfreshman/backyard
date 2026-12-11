// The window in a normal browser, for the Playwright tests: the fake core
// takes the place of the preload's `window.backyard`, then the window's own
// entry starts. Nothing in the app imports this file, so the built app holds
// neither it nor the fake.
import {
	type CoreState,
	FakeApi,
	statusWith,
} from "../src/renderer/src/fake-api.ts";

declare global {
	interface Window {
		/** The fake core, which the tests script (see fixtures.ts). */
		fakeCore: FakeApi;
		/** Core's state when the page opens, which a test may set first. */
		fakeCoreState?: CoreState;
	}
}

const core = new FakeApi(statusWith());
core.set(window.fakeCoreState ?? {});
window.fakeCore = core;
window.backyard = core;

// Imported only now: the window reads `window.backyard` as it starts.
await import("../src/renderer/src/main.tsx");
