import { describe, expect, test } from "vite-plus/test";
import { readLogLine } from "./log-line.ts";

describe("a line of a job's log, as the window shows it", () => {
	test("leaves out the time the runner puts before each line", () => {
		expect(
			readLogLine("2026-12-05T22:50:11.7449645Z Running 48 tests").text,
		).toBe("Running 48 tests");
	});

	test("leaves out the byte order mark the runner puts before its first line", () => {
		expect(
			readLogLine("﻿2026-12-05T22:50:11.7449645Z ##[group]Run tests").text,
		).toBe("##[group]Run tests");
	});

	test("keeps a line without a time as it is", () => {
		expect(readLogLine("  at main (index.ts:3:1)").text).toBe(
			"  at main (index.ts:3:1)",
		);
	});

	test("turns ANSI colour codes into coloured pieces, never into text", () => {
		const line = readLogLine(
			"2026-12-05T22:50:11.7449645Z \u001b[36;1mbun test\u001b[0m: \u001b[31m1 failed\u001b[39m, 47 passed",
		);

		expect(line.text).toBe("bun test: 1 failed, 47 passed");
		expect(line.pieces).toEqual([
			{ text: "bun test", style: "ansi-cyan ansi-bold" },
			{ text: ": ", style: "" },
			{ text: "1 failed", style: "ansi-red" },
			{ text: ", 47 passed", style: "" },
		]);
	});

	test("leaves out other terminal codes, such as clearing the line", () => {
		const line = readLogLine("\u001b[2K\u001b[1Gdone\u001b]8;;\u0007");

		expect(line.text).toBe("done");
		expect(line.pieces).toEqual([{ text: "done", style: "" }]);
	});
});
