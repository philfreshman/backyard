import {
	answerSchema,
	type CallRequest,
	eventLineSchema,
	type ReadAnswer,
} from "@backyard/core";
import {
	type BackyardApi,
	CALL_CHANNEL,
	EVENT_CHANNEL,
	OPEN_CHANNEL,
} from "../shared/api.ts";

type Listener = (event: unknown, ...args: unknown[]) => void;

/** What the API uses of Electron's `ipcRenderer`, so tests can stand in for it. */
export interface WindowIpc {
	invoke(channel: string, ...args: unknown[]): Promise<unknown>;
	on(channel: string, listener: Listener): unknown;
	removeListener(channel: string, listener: Listener): unknown;
}

/**
 * The window's API over Electron's IPC. Every answer and event is read with
 * the messages' schemas, as the CLI reads the socket's.
 */
export function createBackyardApi(ipc: WindowIpc): BackyardApi {
	return {
		async call<Request extends CallRequest>(request: Request) {
			const answer = answerSchema(request.type).safeParse(
				await ipc.invoke(CALL_CHANNEL, request),
			);
			if (!answer.success) {
				throw new Error(
					`Core's answer to ${request.type} does not fit the window`,
				);
			}
			return answer.data as ReadAnswer<Request["type"]>;
		},
		onEvent(listener) {
			const receive: Listener = (_event, line) => {
				// An event the window cannot read is left out, not passed on half.
				const parsed = eventLineSchema.safeParse(line);
				if (parsed.success) listener(parsed.data.event);
			};
			ipc.on(EVENT_CHANNEL, receive);
			// Answers nothing: `removeListener` answers `ipcRenderer` itself,
			// which must not cross the bridge to the page.
			return () => {
				ipc.removeListener(EVENT_CHANNEL, receive);
			};
		},
		onOpen(listener) {
			const receive: Listener = (_event, path) => {
				// Only a screen's path; anything else is left out.
				if (typeof path === "string" && path.startsWith("/")) listener(path);
			};
			ipc.on(OPEN_CHANNEL, receive);
			return () => {
				ipc.removeListener(OPEN_CHANNEL, receive);
			};
		},
	};
}
