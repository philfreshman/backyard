import type { ReadEvent } from "@backyard/core";
import { MemoryCore } from "@backyard/core/testing";
import { describe, expect, test } from "vite-plus/test";
import { FakeApi } from "./fake-api.ts";

const waitingJob = {
	id: 7,
	repo: "me/app",
	queuedAt: new Date("2026-12-11T10:00:00Z"),
	name: "test",
	runId: 70,
	workflowName: "CI",
	headBranch: "main",
	event: "push",
	headRepository: "me/app",
	runUrl: "https://github.com/me/app/actions/runs/70",
};

/** The API on a core that has started. */
async function startedApi(): Promise<FakeApi> {
	const core = new MemoryCore();
	await core.start();
	return new FakeApi(core);
}

describe("the window's API in tests, on a real core", () => {
	test("answers each message with core: a repo added is in core's status", async () => {
		const api = await startedApi();

		await api.call({ type: "add-repo", repo: "me/app", dockerAccess: true });

		expect(await api.call({ type: "status" })).toMatchObject({
			ok: true,
			result: {
				repos: [
					{ name: "me/app", paused: false, dockerAccess: true, gate: "online" },
				],
			},
		});
		expect(api.calls).toEqual([
			{ type: "add-repo", repo: "me/app", dockerAccess: true },
			{ type: "status" },
		]);
	});

	test("refuses a message with a misspelt field, as core does", async () => {
		const api = await startedApi();
		// The window's messages cross into core as values, past TypeScript.
		const misspelt = JSON.parse('{ "type": "list-jobs", "all": true }');

		expect(await api.call(misspelt)).toMatchObject({
			ok: false,
			error: { code: "invalid-message" },
		});
	});

	test("answers the next message of a type with the error a test scripts", async () => {
		const api = await startedApi();

		api.failNext("list-jobs", "failed", "GitHub refused");

		expect(await api.call({ type: "list-jobs" })).toEqual({
			ok: false,
			error: { code: "failed", message: "GitHub refused" },
		});
		expect(await api.call({ type: "list-jobs" })).toMatchObject({ ok: true });
	});

	test("fails every call while core does not answer", async () => {
		const api = await startedApi();

		api.answering = false;

		await expect(api.call({ type: "status" })).rejects.toThrow(
			"Core did not answer",
		);
	});

	test("answers list-jobs and the load in status with the jobs a test scripts, in place of the job loop's", async () => {
		const api = await startedApi();

		api.jobs = { running: [], waiting: [waitingJob] };
		api.load = { running: 0, waiting: 1 };

		expect(await api.call({ type: "list-jobs" })).toEqual({
			ok: true,
			result: { running: [], waiting: [waitingJob] },
		});
		expect(await api.call({ type: "status" })).toMatchObject({
			result: { state: "running", load: { running: 0, waiting: 1 } },
		});
	});

	test("passes on core's events, and those a test sends, with their dates read as Date, as the preload does", async () => {
		const core = new MemoryCore({
			repos: [{ name: "me/app", paused: false, dockerAccess: false }],
		});
		core.gates.holdStarts = true;
		await core.start();
		const api = new FakeApi(core);
		const events: ReadEvent[] = [];
		api.onEvent((event) => events.push(event));
		const finished = {
			id: 1,
			repo: "me/app",
			workflow: "CI",
			job: "test",
			branch: "main",
			jobId: 7,
			runUrl: "https://github.com/me/app/actions/runs/70",
			place: "mac",
			result: "passed",
			finishedAt: new Date("2026-12-11T10:05:00Z"),
			waitedMs: 2000,
			durationMs: 60_000,
		} as const;

		core.gates.comeOnline("me/app");
		api.emit(
			JSON.parse(JSON.stringify({ type: "job-finished", entry: finished })),
		);

		expect(events).toEqual([
			{ type: "gate", repo: "me/app", state: "online" },
			{ type: "job-finished", entry: finished },
		]);
	});
});
