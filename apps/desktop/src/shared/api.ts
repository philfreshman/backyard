// What the preload hands the window (see "Window stack" in docs/app.md).
// Main, the preload and the window share it.
import type { CallRequest, ReadAnswer, ReadEvent } from "@backyard/core";

/** The IPC channel of the window's calls to core: one message, one answer. */
export const CALL_CHANNEL = "backyard:call";

/** The IPC channel on which main sends core's events to the window. */
export const EVENT_CHANNEL = "backyard:event";

/**
 * The IPC channel on which main asks the window to show a screen, by its
 * path such as `/jobs/<container>`: the menu bar icon's job items.
 */
export const OPEN_CHANNEL = "backyard:open";

/**
 * The window's only way to core, as `window.backyard`: the messages the CLI
 * sends over the control socket (see docs/control-socket.md), read with
 * the same schemas.
 */
export interface BackyardApi {
	/** Sends one message to core and answers core's answer. */
	call<Request extends CallRequest>(
		request: Request,
	): Promise<ReadAnswer<Request["type"]>>;
	/** Calls `listener` with each event of core. Answers a function that stops it. */
	onEvent(listener: (event: ReadEvent) => void): () => void;
	/**
	 * Calls `listener` with the path of each screen main asks the window to
	 * show. Answers a function that stops it.
	 */
	onOpen(listener: (path: string) => void): () => void;
}
