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
				permission: string,
				answer: (granted: boolean) => void,
			) => void,
		): void;
		setPermissionCheckHandler(
			handler: (contents: unknown, permission: string) => boolean,
		): void;
	};
}

/**
 * The one permission the window gets: writing to the clipboard, for the
 * job log's "copy". Chromium asks it for `navigator.clipboard.writeText`.
 */
const CLIPBOARD_WRITE = "clipboard-sanitized-write";

/**
 * Keeps the window on Backyard's own page: it loads no other page, opens no
 * other window and gets no permission but writing to the clipboard. The
 * screens change through the
 * URL's hash, which is no navigation. A link to a page on GitHub, such as
 * a job's run, goes to `openInBrowser` instead, and any other link nowhere.
 */
export function guardWindow(
	contents: GuardedContents,
	openInBrowser: (url: string) => void,
): void {
	contents.on("will-navigate", (event) => event.preventDefault());
	contents.setWindowOpenHandler(({ url }) => {
		if (isGitHubPage(url)) openInBrowser(url);
		return { action: "deny" };
	});
	contents.session.setPermissionRequestHandler(
		(_contents, permission, answer) => answer(permission === CLIPBOARD_WRITE),
	);
	contents.session.setPermissionCheckHandler(
		(_contents, permission) => permission === CLIPBOARD_WRITE,
	);
}

/** Whether `url` is a page on github.com, over https. */
function isGitHubPage(url: string): boolean {
	if (!URL.canParse(url)) return false;
	const { protocol, host } = new URL(url);
	return protocol === "https:" && host === "github.com";
}
