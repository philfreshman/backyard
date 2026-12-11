/** What `keepWindow` uses of Electron's `app`, so tests can stand in for it. */
export interface WindowApp {
	on(
		event: "window-all-closed" | "activate" | "before-quit",
		listener: () => void,
	): unknown;
}

/** What `keepWindow` uses of a `BrowserWindow`. */
export interface AppWindow {
	show(): void;
	once(event: "closed", listener: () => void): unknown;
}

/**
 * Opens the main window now, and again on a click on the Dock icon once it
 * was closed. Closing it keeps Backyard running: core runs in the main
 * process, not in the window (see "Structure" in docs/app.md). Once
 * Backyard quits it opens no window: macOS activates the app as the quit
 * closes its window, and a new window would cancel the quit.
 */
export function keepWindow(app: WindowApp, open: () => AppWindow): void {
	let current: AppWindow | undefined;
	let quitting = false;
	const show = () => {
		if (quitting) return;
		if (current) {
			current.show();
			return;
		}
		const window = open();
		current = window;
		window.once("closed", () => {
			if (current === window) current = undefined;
		});
	};
	// Without a listener, Electron quits once the last window is closed.
	app.on("window-all-closed", () => {});
	app.on("before-quit", () => (quitting = true));
	app.on("activate", show);
	show();
}
