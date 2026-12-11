import type { WebPreferences } from "electron";

/**
 * The window's page runs as a web page, not as Node: isolated from the
 * preload, without Node, in Chromium's sandbox. It reaches core only
 * through the preload's small API (see "Security" in docs/security.md).
 */
export function windowPreferences(preload: string): WebPreferences {
	return {
		preload,
		contextIsolation: true,
		nodeIntegration: false,
		sandbox: true,
		webSecurity: true,
		webviewTag: false,
	};
}

/** What `guardWindow` uses of a window's `webContents`. */
export interface GuardedContents {
	on(
		event: "will-navigate",
		listener: (event: { preventDefault(): void }) => void,
	): unknown;
	setWindowOpenHandler(
		handler: (details: { url: string }) => { action: "deny" },
	): void;
	session: {
		setPermissionRequestHandler(
			handler: (
				contents: unknown,
				permission: unknown,
				answer: (granted: boolean) => void,
			) => void,
		): void;
		setPermissionCheckHandler(handler: () => boolean): void;
	};
}

/**
 * Keeps the window on Backyard's own page: it loads no other page, opens no
 * other window and gets no permission. The screens change through the
 * URL's hash, which is no navigation.
 */
export function guardWindow(contents: GuardedContents): void {
	contents.on("will-navigate", (event) => event.preventDefault());
	contents.setWindowOpenHandler(() => ({ action: "deny" }));
	contents.session.setPermissionRequestHandler(
		(_contents, _permission, answer) => answer(false),
	);
	contents.session.setPermissionCheckHandler(() => false);
}
