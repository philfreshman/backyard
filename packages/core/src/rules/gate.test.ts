import { describe, expect, test } from "vite-plus/test";
import { type GateInput, gateState } from "./gate.ts";

const ready: GateInput = {
	app: { quitting: false, paused: false, dockerReachable: true },
	repoPaused: false,
	load: { running: 0, waiting: 0 },
	capacity: { maxParallelJobs: 3, whenFull: "offline", maxTotalJobs: 6 },
};

describe("gateState", () => {
	test("is online when the app runs, Docker answers, the repo is active and there is room", () => {
		expect(gateState(ready)).toEqual({ online: true });
	});

	test("is offline while the app quits", () => {
		const input = { ...ready, app: { ...ready.app, quitting: true } };
		expect(gateState(input)).toEqual({ online: false, reason: "quitting" });
	});

	test("is offline while the app is paused", () => {
		const input = { ...ready, app: { ...ready.app, paused: true } };
		expect(gateState(input)).toEqual({ online: false, reason: "app-paused" });
	});

	test("is offline while Docker is down", () => {
		const input = { ...ready, app: { ...ready.app, dockerReachable: false } };
		expect(gateState(input)).toEqual({ online: false, reason: "docker-down" });
	});

	test("is offline while the repo is paused", () => {
		const input = { ...ready, repoPaused: true };
		expect(gateState(input)).toEqual({ online: false, reason: "repo-paused" });
	});

	describe("follows the capacity rule", () => {
		test("is online below the limit", () => {
			const input = { ...ready, load: { running: 1, waiting: 1 } };
			expect(gateState(input)).toEqual({ online: true });
		});

		test("is offline at the limit", () => {
			const input = { ...ready, load: { running: 2, waiting: 1 } };
			expect(gateState(input)).toEqual({ online: false, reason: "full" });
		});

		test("is offline above the limit", () => {
			const input = { ...ready, load: { running: 3, waiting: 2 } };
			expect(gateState(input)).toEqual({ online: false, reason: "full" });
		});

		test("stays online in Queue mode while the queue has room", () => {
			const input: GateInput = {
				...ready,
				load: { running: 3, waiting: 2 },
				capacity: { ...ready.capacity, whenFull: "queue" },
			};
			expect(gateState(input)).toEqual({ online: true });
		});
	});

	test("names the first reason in the order quitting, app paused, Docker down, repo paused, full", () => {
		const everythingWrong: GateInput = {
			app: { quitting: true, paused: true, dockerReachable: false },
			repoPaused: true,
			load: { running: 3, waiting: 0 },
			capacity: ready.capacity,
		};
		expect(gateState(everythingWrong)).toEqual({
			online: false,
			reason: "quitting",
		});
		const notQuitting = {
			...everythingWrong,
			app: { ...everythingWrong.app, quitting: false },
		};
		expect(gateState(notQuitting)).toEqual({
			online: false,
			reason: "app-paused",
		});
		const notPaused = {
			...notQuitting,
			app: { ...notQuitting.app, paused: false },
		};
		expect(gateState(notPaused)).toEqual({
			online: false,
			reason: "docker-down",
		});
		const dockerUp = {
			...notPaused,
			app: { ...notPaused.app, dockerReachable: true },
		};
		expect(gateState(dockerUp)).toEqual({
			online: false,
			reason: "repo-paused",
		});
		expect(gateState({ ...dockerUp, repoPaused: false })).toEqual({
			online: false,
			reason: "full",
		});
	});
});
