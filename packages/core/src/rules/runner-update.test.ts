import { describe, expect, test } from "vite-plus/test";
import { runnerUpdate } from "./runner-update.ts";

function release(version: string, publishedAt: string) {
	return { version, publishedAt: new Date(publishedAt) };
}

describe("runnerUpdate", () => {
	test("none while the pinned runner is the newest", () => {
		expect(
			runnerUpdate("2.338.2", [
				release("2.338.2", "2026-11-20T10:00:00Z"),
				release("2.338.1", "2026-11-10T10:00:00Z"),
			]),
		).toBeUndefined();
	});

	test("none with no release at all, as when GitHub lists none", () => {
		expect(runnerUpdate("2.338.2", [])).toBeUndefined();
	});

	test("the newest release, and 30 days from the first release newer than the pinned one", () => {
		expect(
			runnerUpdate("2.338.2", [
				release("2.340.0", "2026-12-15T10:00:00Z"),
				release("2.339.0", "2026-12-01T10:00:00Z"),
				release("2.338.2", "2026-11-20T10:00:00Z"),
			]),
		).toEqual({
			pinned: "2.338.2",
			latest: "2.340.0",
			deadline: new Date("2026-12-31T10:00:00Z"),
		});
	});

	test("compares versions by number, not as text", () => {
		expect(
			runnerUpdate("2.99.0", [release("2.100.0", "2026-12-01T00:00:00Z")]),
		).toMatchObject({ latest: "2.100.0" });
		expect(
			runnerUpdate("2.100.0", [release("2.99.0", "2026-12-01T00:00:00Z")]),
		).toBeUndefined();
	});
});
