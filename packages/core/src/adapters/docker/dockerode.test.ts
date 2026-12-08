/**
 * The dockerode side of `DockerApi`, against a small local HTTP server that
 * answers like Docker: what goes into Docker's requests, and how its errors
 * come back. Real Docker runs in `docker.integration.test.ts`.
 */
import { createServer, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, expect, test } from "vite-plus/test";
import type { ContainerSettings } from "./docker-api.ts";
import { dockerodeApi } from "./dockerode.ts";

interface Received {
	method: string;
	url: string;
	body: unknown;
}

type Answer = { status: number; body?: unknown };

let server: Server | undefined;

afterEach(() => {
	server?.close();
	server = undefined;
});

/** Starts a server that answers each request with `answer`. */
async function fakeDocker(answer: (request: Received) => Answer) {
	const received: Received[] = [];
	server = createServer((request, response) => {
		let text = "";
		request.on("data", (chunk: Buffer) => (text += chunk.toString()));
		request.on("end", () => {
			const each = {
				method: request.method ?? "",
				url: request.url ?? "",
				body: text ? JSON.parse(text) : undefined,
			};
			received.push(each);
			const { status, body } = answer(each);
			response.writeHead(status, { "content-type": "application/json" });
			response.end(body === undefined ? "" : JSON.stringify(body));
		});
	});
	await new Promise<void>((resolve) => server?.listen(0, "127.0.0.1", resolve));
	const { port } = server.address() as AddressInfo;
	const docker = dockerodeApi({ host: "127.0.0.1", port, protocol: "http" });
	return { docker, received };
}

test("runContainer sends the settings in the body, and the runner's registration in no URL", async () => {
	const { docker, received } = await fakeDocker(({ url }) =>
		url.startsWith("/containers/create")
			? { status: 201, body: { Id: "abc123" } }
			: { status: 204 },
	);
	const settings: ContainerSettings = {
		image: "backyard-runner:test",
		user: "runner",
		command: ["./run.sh"],
		env: { ACTIONS_RUNNER_INPUT_JITCONFIG: "secret-jit-config" },
		labels: { "backyard.role": "job" },
		mounts: [
			{ type: "volume", source: "cache", target: "/c", readOnly: false },
			{ type: "bind", source: "/mac/diag", target: "/d", readOnly: true },
		],
		network: "container:backyard-jit-1-dind",
		privileged: false,
	};

	await docker.runContainer("backyard-jit-1", settings);

	expect(received).toEqual([
		{
			method: "POST",
			url: "/containers/create?name=backyard-jit-1",
			body: {
				Image: "backyard-runner:test",
				User: "runner",
				Cmd: ["./run.sh"],
				Env: ["ACTIONS_RUNNER_INPUT_JITCONFIG=secret-jit-config"],
				Labels: { "backyard.role": "job" },
				HostConfig: {
					Mounts: [
						{ Type: "volume", Source: "cache", Target: "/c", ReadOnly: false },
						{ Type: "bind", Source: "/mac/diag", Target: "/d", ReadOnly: true },
					],
					NetworkMode: "container:backyard-jit-1-dind",
					Privileged: false,
				},
			},
		},
		{ method: "POST", url: "/containers/abc123/start", body: undefined },
	]);
});

test("a Docker error carries Docker's status and message", async () => {
	const { docker } = await fakeDocker(() => ({
		status: 404,
		body: { message: "No such container: gone" },
	}));

	await expect(docker.removeContainer("gone")).rejects.toMatchObject({
		name: "ContainerEngineError",
		status: 404,
		message: "Removing container gone: No such container: gone",
	});
});

/** Docker's frame of output: stream type (1 stdout, 2 stderr), size, text. */
function frame(stream: 1 | 2, text: string): Buffer {
	const payload = Buffer.from(text);
	const header = Buffer.alloc(8);
	header.writeUInt8(stream, 0);
	header.writeUInt32BE(payload.length, 4);
	return Buffer.concat([header, payload]);
}

/**
 * Starts a server that answers the logs request by calling `write` with the
 * response, and resolves `closed` once the client has closed the request.
 */
async function logsServer(write: (response: ServerResponse) => void) {
	let closed: (() => void) | undefined;
	const requestClosed = new Promise<void>((resolve) => (closed = resolve));
	server = createServer((_request, response) => {
		response.on("close", () => closed?.());
		response.writeHead(200, {
			"content-type": "application/vnd.docker.multiplexed-stream",
		});
		write(response);
	});
	await new Promise<void>((resolve) => server?.listen(0, "127.0.0.1", resolve));
	const { port } = server.address() as AddressInfo;
	const docker = dockerodeApi({ host: "127.0.0.1", port, protocol: "http" });
	return { docker, requestClosed };
}

async function collect(chunks: AsyncIterable<string>): Promise<string> {
	let all = "";
	for await (const chunk of chunks) all += chunk;
	return all;
}

test("logs gives stdout and stderr in the order Docker sent them, also when a frame or a character comes in pieces", async () => {
	const bytes = Buffer.concat([
		frame(1, "Listening for Jobs\n"),
		frame(2, "on stderr\n"),
		frame(1, "√ done\n"),
	]);
	const { docker } = await logsServer((response) => {
		// Cut inside a header and inside the two bytes of "√".
		response.write(bytes.subarray(0, 5));
		response.write(bytes.subarray(5, 46));
		response.end(bytes.subarray(46));
	});

	expect(await collect(docker.logs("backyard-jit-1"))).toBe(
		"Listening for Jobs\non stderr\n√ done\n",
	);
});

test("logs closes Docker's request when the reader stops early", async () => {
	const { docker, requestClosed } = await logsServer((response) => {
		// A running container: its output goes on, and the answer never ends.
		response.write(frame(1, "first\n"));
	});

	for await (const chunk of docker.logs("backyard-jit-1")) {
		expect(chunk).toBe("first\n");
		break;
	}

	await requestClosed;
});

test("logs fails with a ContainerEngineError when the connection breaks", async () => {
	const { docker } = await logsServer((response) => {
		response.write(frame(1, "first\n"));
		setTimeout(() => response.socket?.destroy(), 10);
	});

	await expect(collect(docker.logs("backyard-jit-1"))).rejects.toMatchObject({
		name: "ContainerEngineError",
		message: expect.stringContaining("Reading the output of backyard-jit-1"),
	});
});
