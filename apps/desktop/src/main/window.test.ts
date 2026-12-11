import { describe, expect, test } from "vite-plus/test";
import { type AppWindow, keepWindow, type WindowApp } from "./window.ts";

/**
 * Stands in for Electron's `app` the way it treats windows: when the last
 * window closes and nobody listens for `window-all-closed`, it quits.
 */
class FakeApp implements WindowApp {
	quits = 0;
	readonly #listeners = new Map<string, Array<() => void>>();

	on(
		event: "window-all-closed" | "activate" | "before-quit",
		listener: () => void,
	): void {
		this.#listeners.set(event, [
			...(this.#listeners.get(event) ?? []),
			listener,
		]);
	}

	/** The last window closed. */
	allWindowsClosed(): void {
		const listeners = this.#listeners.get("window-all-closed") ?? [];
		if (listeners.length === 0) this.quits += 1;
		for (const listener of listeners) listener();
	}

	/** Quit was asked for, from the menu, the Dock or a signal. */
	beforeQuit(): void {
		for (const listener of this.#listeners.get("before-quit") ?? []) listener();
	}

	/** A click on the Dock icon, or a start of the app while it runs. */
	activate(): void {
		for (const listener of this.#listeners.get("activate") ?? []) listener();
	}
}

/** Stands in for a `BrowserWindow`. */
class FakeWindow implements AppWindow {
	shows = 0;
	#closed = () => {};

	show(): void {
		this.shows += 1;
	}

	once(_event: "closed", listener: () => void): void {
		this.#closed = listener;
	}

	close(app: FakeApp): void {
		this.#closed();
		app.allWindowsClosed();
	}
}

function keep() {
	const app = new FakeApp();
	const windows: FakeWindow[] = [];
	keepWindow(app, () => {
		const window = new FakeWindow();
		windows.push(window);
		return window;
	});
	return { app, windows };
}

describe("keepWindow", () => {
	test("opens the window", () => {
		const { windows } = keep();

		expect(windows).toHaveLength(1);
	});

	test("closing the window keeps Backyard running", () => {
		const { app, windows } = keep();

		windows[0]?.close(app);

		expect(app.quits).toBe(0);
	});

	test("a Dock click after the window was closed opens it again", () => {
		const { app, windows } = keep();
		windows[0]?.close(app);

		app.activate();

		expect(windows).toHaveLength(2);
	});

	test("a Dock click while the window is open shows it, without a second one", () => {
		const { app, windows } = keep();

		app.activate();

		expect(windows).toHaveLength(1);
		expect(windows[0]?.shows).toBe(1);
	});

	test("opens no window once Backyard quits, when macOS activates the app as its window closes", () => {
		const { app, windows } = keep();

		app.beforeQuit();
		windows[0]?.close(app);
		app.activate();

		expect(windows).toHaveLength(1);
	});
});
