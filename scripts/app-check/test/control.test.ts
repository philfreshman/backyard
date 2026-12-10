import { mkdtempSync, rmSync } from "node:fs";
import { createServer, type Server } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, test } from "vite-plus/test";
import { socketControl } from "../control.ts";

let folder: string;
let server: Server | undefined;

beforeEach(() => {
	folder = mkdtempSync(join(tmpdir(), "app-check-test-"));
});

afterEach(async () => {
	await new Promise((resolve) =>
		server ? server.close(resolve) : resolve(undefined),
	);
	server = undefined;
	rmSync(folder, { recursive: true, force: true });
});

/** Serves a stand-in app on a socket that answers each line with `answer`. */
async function serve(
	answer: (line: string) => string | undefined,
): Promise<string> {
	const path = join(folder, "backyard.sock");
	server = createServer((socket) => {
		socket.setEncoding("utf8");
		socket.on("data", (line: string) => {
			const reply = answer(line);
			if (reply !== undefined) socket.end(reply);
		});
	});
	await new Promise<void>((resolve) => server?.listen(path, resolve));
	return path;
}

describe("socketControl", () => {
	test("sends a message as one line of JSON and reads the answer", async () => {
		const sent: string[] = [];
		const path = await serve((line) => {
			sent.push(line);
			return '{"ok":true,"result":{"state":"running"}}\n';
		});

		const answer = await socketControl(path).ask({ type: "status" });

		expect(sent).toEqual(['{"type":"status"}\n']);
		expect(answer).toEqual({ ok: true, result: { state: "running" } });
	});

	test("answers undefined when no app has a socket", async () => {
		const answer = await socketControl(join(folder, "backyard.sock")).ask({
			type: "status",
		});

		expect(answer).toBeUndefined();
	});

	test("gives up on an app that does not answer in time", async () => {
		const path = await serve(() => undefined);

		await expect(
			socketControl(path, 20).ask({ type: "status" }),
		).rejects.toThrow("No answer to status within 20 ms");
	});
});
