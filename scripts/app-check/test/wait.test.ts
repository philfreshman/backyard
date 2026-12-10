import { describe, expect, test } from "vite-plus/test";
import { CheckFailed, Interrupted, waitFor } from "../wait.ts";

describe("waitFor", () => {
	test("answers what the attempt answers once it is there", async () => {
		let tries = 0;

		const result = await waitFor(() => (++tries === 3 ? "ready" : undefined), {
			what: "it",
			limitMs: 1_000,
			everyMs: 1,
		});

		expect(result).toBe("ready");
		expect(tries).toBe(3);
	});

	test("fails once the time limit has passed", async () => {
		const waiting = waitFor(() => undefined, {
			what: "the socket",
			limitMs: 20,
			everyMs: 5,
		});

		await expect(waiting).rejects.toThrow(CheckFailed);
		await expect(waiting).rejects.toThrow("Waited 0.02 s for the socket");
	});

	test("stops at once when the thing it waits for has died", async () => {
		const waiting = waitFor(() => undefined, {
			what: "the socket",
			limitMs: 60_000,
			gaveUp: () => "the app exited with code 1",
		});

		await expect(waiting).rejects.toThrow(
			"Stopped waiting for the socket: the app exited with code 1",
		);
	});

	test("stops with Interrupted when the signal aborts", async () => {
		const interrupt = new AbortController();
		setTimeout(() => interrupt.abort(), 10);

		const waiting = waitFor(() => undefined, {
			what: "core",
			limitMs: 60_000,
			everyMs: 30_000,
			signal: interrupt.signal,
		});

		await expect(waiting).rejects.toThrow(Interrupted);
	});
});
