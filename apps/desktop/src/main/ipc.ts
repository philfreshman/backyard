import type { CoreEvent } from "@backyard/core";
import { CALL_CHANNEL, EVENT_CHANNEL, OPEN_CHANNEL } from "../shared/api.ts";

/** What `serveCalls` reads of an IPC call: the frame it came from. */
export interface CallEvent {
	senderFrame: { url: string; parent: unknown } | null;
}

/** What `serveCalls` uses of Electron's `ipcMain`. */
export interface CallReceiver {
	handle(
		channel: string,
		handler: (event: CallEvent, input: unknown) => Promise<unknown>,
	): void;
}

export interface ServeCallsOptions {
	/** The URL of Backyard's page in the window. */
	page: string;
	/** Answers one message to core: `answerMessage` from core. */
	answer: (input: unknown) => Promise<unknown>;
}

/**
 * Answers the window's calls to core. Only Backyard's own page may call,
 * from its top frame: a call from any other page or frame never reaches
 * core.
 */
export function serveCalls(
	ipc: CallReceiver,
	options: ServeCallsOptions,
): void {
	ipc.handle(CALL_CHANNEL, async (event, input) => {
		if (!fromPage(event, options.page)) {
			throw new Error("Only Backyard's window may call core");
		}
		return options.answer(input);
	});
}

/** Whether `event` came from the top frame of `page`, whatever its hash. */
function fromPage(event: CallEvent, page: string): boolean {
	const frame = event.senderFrame;
	if (!frame || frame.parent !== null) return false;
	return withoutHash(frame.url) === withoutHash(page);
}

function withoutHash(url: string): string {
	const parsed = new URL(url);
	parsed.hash = "";
	return parsed.href;
}

/** What `forwardEvents` uses of a window's `webContents`. */
export interface EventReceiver {
	send(channel: string, line: unknown): void;
	once(event: "destroyed", listener: () => void): unknown;
}

/** Sends each event of core to the window, as the socket's `subscribe` lines, until it closes. */
export function forwardEvents(
	core: { onEvent(listener: (event: CoreEvent) => void): () => void },
	contents: EventReceiver,
): void {
	const stop = core.onEvent((event) => contents.send(EVENT_CHANNEL, { event }));
	contents.once("destroyed", stop);
}

/** Asks the window to show the screen of `path`, such as `/jobs/<container>`. */
export function openScreen(
	contents: Pick<EventReceiver, "send">,
	path: string,
): void {
	contents.send(OPEN_CHANNEL, path);
}
