import type { ReadEvent } from "@backyard/core";
import { describe, expect, test } from "vite-plus/test";
import { FakeApi, statusWith } from "./fake-api.ts";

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

describe("the fake core behind the window's API", () => {
	test("answers list-jobs with the jobs it was given", async () => {
		const api = new FakeApi(statusWith());
		api.jobs = { running: [], waiting: [waitingJob] };

		expect(await api.call({ type: "list-jobs" })).toEqual({
			ok: true,
			result: { running: [], waiting: [waitingJob] },
		});
	});

	test("takes changes to core's status, keeping the rest, and new jobs", async () => {
		const api = new FakeApi(statusWith({ paused: true }));
		const repo = { name: "me/app", paused: false, dockerAccess: false };

		api.set({
			status: { repos: [{ ...repo, gate: "online" }] },
			jobs: { running: [], waiting: [waitingJob] },
		});

		expect(await api.call({ type: "status" })).toEqual({
			ok: true,
			result: statusWith({
				paused: true,
				repos: [{ ...repo, gate: "online" }],
			}),
		});
		expect(await api.call({ type: "list-jobs" })).toEqual({
			ok: true,
			result: { running: [], waiting: [waitingJob] },
		});
	});

	test("refuses a state that does not fit core's messages when it is set", () => {
		const api = new FakeApi(statusWith());
		// A test's state crosses into the page as JSON, past TypeScript.
		const notAStatus = JSON.parse('{ "status": { "paused": "yes" } }');
		const notAJobList = JSON.parse('{ "jobs": { "running": [] } }');

		expect(() => api.set(notAStatus)).toThrow();
		expect(() => api.set(notAJobList)).toThrow();
	});

	test("reads a date given as ISO text as a Date, as the preload does", async () => {
		const api = new FakeApi(statusWith());
		// A test hands the fake its state as JSON, where a date is text.
		api.jobs = JSON.parse(
			JSON.stringify({ running: [], waiting: [waitingJob] }),
		);

		const answer = await api.call({ type: "list-jobs" });

		expect(answer.ok && answer.result.waiting[0]?.queuedAt).toEqual(
			new Date("2026-12-11T10:00:00Z"),
		);
	});

	test("sends an event with its dates read as Date, as the preload does", () => {
		const api = new FakeApi(statusWith());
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

		api.emit(
			JSON.parse(JSON.stringify({ type: "job-finished", entry: finished })),
		);

		expect(events).toEqual([{ type: "job-finished", entry: finished }]);
	});

	test("refuses a message with a misspelt field, as core does", async () => {
		const api = new FakeApi(statusWith());
		// The window's messages cross into core as values, past TypeScript.
		const misspelt = JSON.parse('{ "type": "list-jobs", "all": true }');

		expect(await api.call(misspelt)).toMatchObject({
			ok: false,
			error: { code: "invalid-message" },
		});
	});

	test("answers the next message of a type with the error a test scripts", async () => {
		const api = new FakeApi(statusWith());

		api.failNext("list-jobs", "failed", "GitHub refused");

		expect(await api.call({ type: "list-jobs" })).toEqual({
			ok: false,
			error: { code: "failed", message: "GitHub refused" },
		});
		expect(await api.call({ type: "list-jobs" })).toMatchObject({ ok: true });
	});
});
