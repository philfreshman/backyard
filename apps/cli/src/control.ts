import { createConnection } from "node:net";
import {
	answerSchema,
	type CallRequest,
	type ReadAnswer,
} from "@backyard/core";

/** No app listens: the socket file is missing, or left by an app that ended. */
const NOBODY_ANSWERS = new Set(["ENOENT", "ECONNREFUSED"]);

/**
 * Sends `request` to the app on its control socket and reads its answer
 * (see docs/control-socket.md), or `undefined` when no app answers. Throws
 * when the answer has not come within `limitMs`.
 */
export async function ask<Request extends CallRequest>(
	socket: string,
	request: Request,
	limitMs: number,
): Promise<ReadAnswer<Request["type"]> | undefined> {
	const line = await exchange(socket, JSON.stringify(request), limitMs).catch(
		(error: unknown) => {
			if (!(error instanceof TimeoutError)) throw error;
			throw new Error(
				`Backyard did not answer ${request.type} within ${limitMs / 1000} s.`,
			);
		},
	);
	if (line === undefined) return undefined;
	const parsed = answerSchema(request.type).safeParse(parseJson(line));
	if (!parsed.success) {
		throw new Error(
			`The app's answer to ${request.type} does not fit this CLI. Install the CLI from the same version as the app.`,
		);
	}
	return parsed.data as ReadAnswer<Request["type"]>;
}

function parseJson(line: string): unknown {
	try {
		return JSON.parse(line) as unknown;
	} catch {
		return undefined;
	}
}

class TimeoutError extends Error {}

/**
 * Sends `message` as one line, and reads the one line the app answers
 * within `limitMs`.
 */
function exchange(
	socket: string,
	message: string,
	limitMs: number,
): Promise<string | undefined> {
	return new Promise((resolve, reject) => {
		const connection = createConnection(socket);
		const timer = setTimeout(() => {
			connection.destroy();
			reject(new TimeoutError());
		}, limitMs);
		connection.on("close", () => clearTimeout(timer));
		let received = "";
		connection.setEncoding("utf8");
		connection.on("connect", () => connection.write(`${message}\n`));
		connection.on("data", (chunk: string) => {
			received += chunk;
			const end = received.indexOf("\n");
			if (end === -1) return;
			connection.destroy();
			resolve(received.slice(0, end));
		});
		connection.on("error", (error: NodeJS.ErrnoException) => {
			if (NOBODY_ANSWERS.has(error.code ?? "")) resolve(undefined);
			else reject(error);
		});
		connection.on("end", () =>
			reject(new Error("Backyard closed the connection without an answer.")),
		);
	});
}
