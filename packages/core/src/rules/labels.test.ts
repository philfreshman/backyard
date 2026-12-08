import { describe, expect, test } from "vite-plus/test";
import { runnerCanTake } from "./labels.ts";

const runner = ["self-hosted", "backyard"];

describe("runnerCanTake", () => {
	test.each([
		[["backyard"], true],
		[["self-hosted", "backyard"], true],
		[["self-hosted"], true],
		[["Backyard"], true],
		[["BACKYARD", "Self-Hosted"], true],
		[["backyard", "backyard"], true],
		[["ubuntu-latest"], false],
		[["backyard", "gpu"], false],
		[["self-hosted", "macOS", "ARM64"], false],
		[["backyard-gate"], false],
		[[], false],
	])("a job on %j: %s", (jobLabels, expected) => {
		expect(runnerCanTake(jobLabels, runner)).toBe(expected);
	});

	test("compares the runner's labels without case too", () => {
		expect(runnerCanTake(["backyard"], ["Self-Hosted", "BackYard"])).toBe(true);
	});
});
