import { describe, expect, test } from "vite-plus/test";
import { JOB_IMAGE } from "../docker/docker.ts";
import { FakeGates } from "./fake.ts";
import { type GateEvent, GateError, RUNNER_VERSION } from "./gates.ts";

async function gatesWithEvents() {
	const gates = new FakeGates();
	const events: GateEvent[] = [];
	gates.onEvent((event) => events.push(event));
	await gates.install("2.338.2");
	return { gates, events };
}

describe("FakeGates", () => {
	test("an added gate comes online when it starts, and goes offline when it stops", async () => {
		const { gates, events } = await gatesWithEvents();
		await gates.add("me/app");

		await gates.start("me/app");
		await gates.stop("me/app");

		expect(events).toEqual([
			{ repo: "me/app", state: "starting" },
			{ repo: "me/app", state: "online" },
			{ repo: "me/app", state: "offline" },
		]);
		expect(gates.running).toEqual(new Set());
	});

	test("a gate that is not added cannot start", async () => {
		const { gates } = await gatesWithEvents();

		await expect(gates.start("me/app")).rejects.toThrow(GateError);
	});

	test("a gate cannot be added before the runner is installed, as with the real gates", async () => {
		const gates = new FakeGates();

		await expect(gates.add("me/app")).rejects.toThrow(GateError);
		expect(gates.added).toEqual(new Set());
	});

	test("crash ends a running gate with an error", async () => {
		const { gates, events } = await gatesWithEvents();
		await gates.add("me/app");
		await gates.start("me/app");

		gates.crash("me/app", "Runner.Listener exited with code 1");

		expect(events.at(-1)).toEqual({
			repo: "me/app",
			state: "error",
			message: "Runner.Listener exited with code 1",
		});
		expect(gates.running).toEqual(new Set());
	});

	test("remove stops the gate and forgets it", async () => {
		const { gates, events } = await gatesWithEvents();
		await gates.add("me/app");
		await gates.start("me/app");

		await gates.remove("me/app");

		expect(events.at(-1)).toEqual({ repo: "me/app", state: "offline" });
		expect(gates.added).toEqual(new Set());
	});

	test("failNext makes the next call fail, and calls are recorded", async () => {
		const { gates } = await gatesWithEvents();
		gates.failNext("add", new GateError("GitHub refused"));

		await expect(gates.add("me/app")).rejects.toThrow("GitHub refused");
		await gates.add("me/app");
		await gates.stopLeftovers();

		expect(gates.calls).toEqual([
			{ method: "install", args: ["2.338.2"] },
			{ method: "add", args: ["me/app"] },
			{ method: "add", args: ["me/app"] },
			{ method: "stopLeftovers", args: [] },
		]);
	});

	test("an unsubscribed listener hears nothing more", async () => {
		const gates = new FakeGates();
		const events: GateEvent[] = [];
		const unsubscribe = gates.onEvent((event) => events.push(event));
		await gates.install("2.338.2");
		await gates.add("me/app");
		unsubscribe();

		await gates.start("me/app");

		expect(events).toEqual([]);
	});
});

describe("RUNNER_VERSION", () => {
	test("is the runner version the job image's tag starts with", () => {
		expect(RUNNER_VERSION).toMatch(/^\d+\.\d+\.\d+$/);
		expect(JOB_IMAGE).toContain(`:${RUNNER_VERSION}-`);
	});
});
