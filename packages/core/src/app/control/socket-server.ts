import { chmod, lstat, mkdir, unlink } from "node:fs/promises";
import { connect, createServer, type Server, type Socket } from "node:net";
import { dirname, join } from "node:path";
import {
	type Answer,
	errorAnswer,
	MAX_MESSAGE_BYTES,
	parseRequest,
} from "../../rules/messages.ts";
import {
	answerRequest,
	type ControlledCore,
	subscribeEvents,
} from "./handlers.ts";

/** The socket's name in the app's data folder. */
const SOCKET_NAME = "backyard.sock";

/**
 * The longest path of a Unix socket on macOS, in bytes: `sun_path` holds
 * 104, the last for the closing zero.
 */
const MAX_PATH_BYTES = 103;

/** How long a client has to send its message, and to read its answer. */
const DEFAULT_IDLE_MS = 10_000;

/** How long `close` lets answers in flight finish before it cuts them off. */
const CLOSE_GRACE_MS = 2_000;

/** How long the check for another app on the socket waits for an answer. */
const PROBE_MS = 1_000;

/**
 * How far an event stream may fall behind, in bytes not yet taken by its
 * client, before the server cuts it off: a client that does not read cannot
 * make the app hold every event.
 */
const MAX_BEHIND_BYTES = 1024 * 1024;

/** At most this many clients at once; the server closes the others at once. */
const MAX_CONNECTIONS = 32;

/** Where the socket of the app with this data folder is. */
export function socketPath(dataFolder: string): string {
	return join(dataFolder, SOCKET_NAME);
}

export interface ControlSocketOptions {
	/** The socket's path: `socketPath` of the app's data folder. */
	path: string;
	core: ControlledCore;
	/** How long a client has to send its message and read its answer. */
	idleMs?: number;
}

/** The control socket, while it serves. */
export interface ControlSocket {
	/**
	 * Stops taking connections, lets the answers in flight finish for a
	 * moment, ends every event stream, and removes the socket file.
	 */
	close(): Promise<void>;
}

/**
 * Serves core's messages on a Unix socket, readable only by the Mac user
 * the app runs as (see "The control socket" in docs/overview.md). A client
 * sends one message as a line of JSON and gets one line back; after a
 * `subscribe`, one line per event follows until either side closes.
 *
 * Throws when the path is too long for a Unix socket, when the folder is
 * not a folder of the user's own, or when another app answers on the
 * socket. A socket file that nobody answers on, left by a crash, is
 * replaced.
 */
export async function serveControlSocket(
	options: ControlSocketOptions,
): Promise<ControlSocket> {
	const { path } = options;
	// First, so the data folder is the user's only even without the socket.
	await secureFolder(dirname(path));
	checkPathLength(path);
	await removeStaleSocket(path);
	const connections = new Map<Socket, Connection>();
	const server = createServer({ allowHalfOpen: true }, (socket) => {
		connections.set(socket, serveConnection(socket, options));
		socket.on("close", () => connections.delete(socket));
	});
	server.maxConnections = MAX_CONNECTIONS;
	await listen(server, path);
	try {
		// The folder is the user's only, so there is no moment in which
		// another user could reach the socket before this.
		await chmod(path, 0o600);
	} catch (error) {
		await closeServer(server, connections);
		throw error;
	}
	return { close: () => closeServer(server, connections) };
}

function checkPathLength(path: string): void {
	const bytes = Buffer.byteLength(path);
	if (bytes <= MAX_PATH_BYTES) return;
	throw new Error(
		`The control socket's path is ${bytes} bytes long, and macOS allows at most ${MAX_PATH_BYTES}: ${path}. Use a data folder with a shorter path.`,
	);
}

/**
 * Makes the folder if it is missing, checks that it is a real folder of the
 * user's, and makes it the user's only (mode 0700): it holds the tokens,
 * the gates' registrations and the socket.
 */
async function secureFolder(folder: string): Promise<void> {
	await mkdir(folder, { recursive: true, mode: 0o700 });
	const stats = await lstat(folder);
	if (!stats.isDirectory()) {
		throw new Error(
			`${folder} must be a folder, not a link or a file, to hold the control socket`,
		);
	}
	if (stats.uid !== process.getuid?.()) {
		throw new Error(`${folder} belongs to another user`);
	}
	if ((stats.mode & 0o077) !== 0) await chmod(folder, 0o700);
}

/**
 * Removes a socket file left by an app that crashed. Leaves alone, and
 * throws for, a socket another app answers on and a file that is not a
 * socket.
 */
async function removeStaleSocket(path: string): Promise<void> {
	const stats = await lstat(path).catch((error: NodeJS.ErrnoException) => {
		if (error.code === "ENOENT") return undefined;
		throw error;
	});
	if (stats === undefined) return;
	if (!stats.isSocket()) {
		throw new Error(
			`${path} exists and is not a socket; Backyard leaves it alone. Move it away and start Backyard again.`,
		);
	}
	if (await answers(path)) {
		throw new Error(`Another Backyard answers on ${path}`);
	}
	await unlink(path);
}

/** Whether a server answers on the socket, asked for at most `PROBE_MS`. */
function answers(path: string): Promise<boolean> {
	return new Promise((resolve) => {
		const probe = connect(path);
		const done = (answered: boolean) => {
			clearTimeout(timer);
			probe.destroy();
			resolve(answered);
		};
		// No answer in time: something holds the socket, so it is not stale.
		const timer = setTimeout(() => done(true), PROBE_MS);
		probe.on("connect", () => done(true));
		probe.on("error", () => done(false));
	});
}

function listen(server: Server, path: string): Promise<void> {
	return new Promise((resolve, reject) => {
		server.once("error", reject);
		server.listen(path, () => {
			server.off("error", reject);
			resolve();
		});
	});
}

/** A client's connection, as `close` sees it. */
interface Connection {
	/** Ends the connection, or once its answer is written when core works on it. */
	end(): void;
}

/**
 * Stops taking connections, ends every connection once its answer is
 * written, and cuts off the ones still open after `CLOSE_GRACE_MS`. Node
 * removes the socket file.
 */
async function closeServer(
	server: Server,
	connections: ReadonlyMap<Socket, Connection>,
): Promise<void> {
	const closed = new Promise<void>((resolve) => server.close(() => resolve()));
	for (const connection of connections.values()) connection.end();
	const timer = setTimeout(() => {
		for (const socket of connections.keys()) socket.destroy();
	}, CLOSE_GRACE_MS);
	await closed;
	clearTimeout(timer);
}

/** Reads one message from the client, and answers it. */
function serveConnection(
	socket: Socket,
	options: ControlSocketOptions,
): Connection {
	// A client that went away is no error of the app's.
	socket.on("error", () => socket.destroy());
	const idleMs = options.idleMs ?? DEFAULT_IDLE_MS;
	// The client has `idleMs` in all to send its message, however it
	// trickles in, and then to read its answer; the time core works on the
	// message does not count.
	const deadline = setTimeout(
		() => finish(errorAnswer("timeout", "No whole message came in time")),
		idleMs,
	);
	socket.on("close", () => clearTimeout(deadline));
	socket.on("timeout", () => socket.destroy());
	const state = {
		read: false,
		answering: false,
		chunks: [] as Buffer[],
		bytes: 0,
	};
	const stopReading = () => {
		state.read = true;
		state.chunks = [];
		clearTimeout(deadline);
	};
	const finish = (answer: Answer) => {
		stopReading();
		state.answering = false;
		socket.setTimeout(idleMs);
		socket.end(`${JSON.stringify(answer)}\n`);
	};
	socket.on("data", (chunk: Buffer) => {
		// After its message, what a client sends is not read.
		if (state.read) return;
		const end = chunk.indexOf(0x0a);
		const part = end === -1 ? chunk : chunk.subarray(0, end);
		state.bytes += part.length;
		if (state.bytes > MAX_MESSAGE_BYTES) {
			finish(errorAnswer("too-large", "A message may be at most 64 KB"));
			return;
		}
		state.chunks.push(part);
		if (end !== -1) read(Buffer.concat(state.chunks));
	});
	// The client may end its message by closing its side instead.
	socket.on("end", () => {
		if (!state.read) read(Buffer.concat(state.chunks));
	});
	const read = (line: Buffer) => {
		stopReading();
		const parsed = parseLine(line);
		if (!parsed.ok) finish(parsed);
		else if (parsed.request.type === "subscribe") stream(socket, options.core);
		else {
			state.answering = true;
			void answerRequest(options.core, parsed.request).then(finish);
		}
	};
	return {
		end: () => {
			// A message that comes after this would reach a core that quits.
			if (!state.read) {
				finish(errorAnswer("not-running", "Backyard is quitting"));
			} else if (!state.answering) socket.end();
		},
	};
}

/** The message on one line from a client, or the error answer for it. */
function parseLine(line: Buffer): ReturnType<typeof parseRequest> {
	let input: unknown;
	try {
		input = JSON.parse(line.toString("utf8"));
	} catch {
		// JSON.parse's message quotes the line, which may hold a token.
		return errorAnswer("bad-json", "A message must be one line of JSON");
	}
	return parseRequest(input);
}

/**
 * Answers `subscribe`, then writes every event of core to the client until
 * it closes, or until it falls `MAX_BEHIND_BYTES` behind.
 */
function stream(socket: Socket, core: ControlledCore): void {
	const write = (line: unknown) => {
		if (socket.writableLength > MAX_BEHIND_BYTES) socket.destroy();
		else socket.write(`${JSON.stringify(line)}\n`);
	};
	write({ ok: true, result: null } satisfies Answer);
	// The client ended its side, now or with its message: the stream ends
	// too, since a client that goes away later could not be told apart.
	if (socket.readableEnded) {
		socket.end();
		return;
	}
	const unsubscribe = subscribeEvents(core, write);
	socket.on("close", unsubscribe);
	socket.on("end", () => socket.end());
}
