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
	/** Shows the screen of `path`, such as `/jobs/<container>`, in the open window. */
	open(path: string): void;
	once(event: "closed", listener: () => void): unknown;
}

/**
 * Opens the main window now, and again on a click on the Dock icon once it
 * was closed. Closing it keeps Backyard running: core runs in the main
 * process, not in the window (see "Structure" in docs/app.md). Once
 * Backyard quits it opens no window: macOS activates the app as the quit
 * closes its window, and a new window would cancel the quit.
 *
 * Answers how to show the window from elsewhere, such as the menu bar
 * icon: at the screen of `path` when given, which a new window opens on.
 */
export function keepWindow(
	app: WindowApp,
	open: (path?: string) => AppWindow,
): (path?: string) => void {
	let current: AppWindow | undefined;
	let quitting = false;
	const show = (path?: string) => {
		if (quitting) return;
		if (current) {
			current.show();
			if (path !== undefined) current.open(path);
			return;
		}
		const window = open(path);
		current = window;
		window.once("closed", () => {
			if (current === window) current = undefined;
		});
	};
	// Without a listener, Electron quits once the last window is closed.
	app.on("window-all-closed", () => {});
	app.on("before-quit", () => (quitting = true));
	app.on("activate", () => show());
	show();
	return show;
}
