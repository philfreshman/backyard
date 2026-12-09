import { describe, expect, test } from "vite-plus/test";
import { extraRunners } from "./runners.ts";

const now = new Date("2026-12-09T12:00:00Z");
const GRACE_MS = 60_000;

function runner(name: string, secondsAgo: number) {
	return { name, startedAt: new Date(now.getTime() - secondsAgo * 1000) };
}

function names(runners: Array<{ name: string }>): string[] {
	return runners.map(({ name }) => name);
}

describe("extraRunners", () => {
	test("keeps every runner while each has a queued job to take", () => {
		const idle = [runner("a", 120), runner("b", 120)];
		expect(extraRunners(idle, 2, now, GRACE_MS)).toEqual([]);
	});

	test("stops the runners beyond the queued jobs, oldest first", () => {
		const idle = [runner("new", 90), runner("old", 300), runner("mid", 120)];
		expect(names(extraRunners(idle, 1, now, GRACE_MS))).toEqual(["old", "mid"]);
	});

	test("gives a runner its grace period first", () => {
		const idle = [runner("young", 30), runner("old", 120)];
		expect(names(extraRunners(idle, 0, now, GRACE_MS))).toEqual(["old"]);
	});

	test("stops a runner once its grace period has passed exactly", () => {
		const idle = [runner("a", 60)];
		expect(names(extraRunners(idle, 0, now, GRACE_MS))).toEqual(["a"]);
	});
});
