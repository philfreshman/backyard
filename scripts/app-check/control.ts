import { createConnection } from "node:net";

/** A message to the running app (see "The control socket" in docs/overview.md). */
export type ControlMessage = { type: string } & Record<string, unknown>;

/** The app's answer to one message. */
export type ControlAnswer =
	| { ok: true; result: unknown }
	| { ok: false; error: { code: string; message: string } };

/**
 * How the check talks to the running app. The socket is the only way so
 * far; #28's `backyard` CLI can stand in for it with an implementation that
 * runs the CLI, and the check stays as it is.
 */
export interface Control {
	/**
	 * Sends one message and answers the app's answer, or `undefined` when no
	 * app answers (the socket is missing, or nobody listens on it).
	 */
	ask(message: ControlMessage): Promise<ControlAnswer | undefined>;
}

/** The app gives a client 10 s to read its answer; the check waits as long. */
const ANSWER_LIMIT_MS = 10_000;

/** No app listens: the socket file is missing, or left by an app that ended. */
const NOBODY_ANSWERS = new Set(["ENOENT", "ECONNREFUSED"]);

/** Talks to the app over its control socket at `path`, like `nc -U` would. */
export function socketControl(
	path: string,
	limitMs = ANSWER_LIMIT_MS,
): Control {
	return { ask: (message) => askSocket(path, message, limitMs) };
}

/** Sends `message` as one line of JSON, and reads one line back. */
function askSocket(
	path: string,
	message: ControlMessage,
	limitMs: number,
): Promise<ControlAnswer | undefined> {
	return new Promise((resolve, reject) => {
		const socket = createConnection(path);
		let received = "";
		socket.setEncoding("utf8");
		socket.setTimeout(limitMs, () => {
			socket.destroy();
			reject(new Error(`No answer to ${message.type} within ${limitMs} ms`));
		});
		socket.on("connect", () => socket.write(`${JSON.stringify(message)}\n`));
		socket.on("data", (chunk: string) => {
			received += chunk;
			const end = received.indexOf("\n");
			if (end === -1) return;
			socket.destroy();
			try {
				resolve(JSON.parse(received.slice(0, end)) as ControlAnswer);
			} catch {
				reject(new Error(`The answer to ${message.type} is not JSON`));
			}
		});
		socket.on("error", (error: NodeJS.ErrnoException) => {
			if (NOBODY_ANSWERS.has(error.code ?? "")) resolve(undefined);
			else reject(error);
		});
		socket.on("end", () =>
			reject(
				new Error(
					`The app closed the socket without answering ${message.type}`,
				),
			),
		);
	});
}
