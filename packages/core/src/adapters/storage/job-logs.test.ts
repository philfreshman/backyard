import {
	mkdir,
	mkdtemp,
	readdir,
	rm,
	stat,
	utimes,
	writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, test } from "vite-plus/test";
import { jobLogs } from "./job-logs.ts";

let data: string;

beforeEach(async () => {
	data = await mkdtemp(join(tmpdir(), "backyard-logs-"));
});

afterEach(async () => {
	await rm(data, { recursive: true, force: true });
});

describe("jobLogs", () => {
	test("puts a job's log file in the logs folder, which it makes", async () => {
		const path = await jobLogs(data).logFile("backyard-me-app-101");

		expect(path).toBe(join(data, "logs", "backyard-me-app-101.log"));
		expect((await stat(dirname(path))).isDirectory()).toBe(true);
	});

	test.each(["../settings", "me/app", "", ".."])(
		"refuses the job name %j, which is no plain file name",
		async (name) => {
			await expect(jobLogs(data).logFile(name)).rejects.toThrow(
				/not a job name/,
			);
		},
	);

	test("deletes the logs last written before the cutoff, and answers their paths", async () => {
		const logs = jobLogs(data);
		const cutoff = new Date("2026-11-08T00:00:00Z");
		const [old, recent] = await Promise.all([
			logs.logFile("old"),
			logs.logFile("recent"),
		]);
		await writeFile(old, "old log");
		await writeFile(recent, "recent log");
		await utimes(old, cutoff, new Date(cutoff.getTime() - 1000));
		await utimes(recent, cutoff, cutoff);

		expect(await logs.deleteOlderThan(cutoff)).toEqual([old]);
		expect(await readdir(join(data, "logs"))).toEqual(["recent.log"]);
	});

	test("leaves a folder in the logs folder, and needs no logs folder", async () => {
		const logs = jobLogs(data);
		expect(await logs.deleteOlderThan(new Date())).toEqual([]);

		await mkdir(join(data, "logs", "folder.log"), { recursive: true });
		await utimes(join(data, "logs", "folder.log"), 0, 0);

		expect(await logs.deleteOlderThan(new Date())).toEqual([]);
		expect(await readdir(join(data, "logs"))).toEqual(["folder.log"]);
	});

	test("leaves a file that is no log, such as the .DS_Store Finder writes", async () => {
		const logs = jobLogs(data);
		const finder = join(dirname(await logs.logFile("job")), ".DS_Store");
		await writeFile(finder, "finder");
		await utimes(finder, 0, 0);

		expect(await logs.deleteOlderThan(new Date())).toEqual([]);
		expect(await readdir(join(data, "logs"))).toEqual([".DS_Store"]);
	});
});

describe("reading a job's log", () => {
	test("answers its whole lines and where the next read starts", async () => {
		const logs = jobLogs(data);
		await writeFile(await logs.logFile("job"), "first\nsecond ✓\nthi");

		const read = await logs.read("job", 0);

		expect(read).toEqual({ lines: ["first", "second ✓"], next: 17 });
	});

	test("goes on where the last read ended, once a line is whole", async () => {
		const logs = jobLogs(data);
		const file = await logs.logFile("job");
		await writeFile(file, "first\nsecond\nthi");
		const { next } = await logs.read("job", 0);

		expect(await logs.read("job", next)).toEqual({ lines: [], next });
		await writeFile(file, "first\nsecond\nthird\n");
		expect(await logs.read("job", next)).toEqual({
			lines: ["third"],
			next: next + 6,
		});
	});

	test("answers at most about maxReadBytes at a time, in whole lines", async () => {
		const logs = jobLogs(data, { maxReadBytes: 16 });
		await writeFile(await logs.logFile("job"), "line 1\nline 2\nline 3\n");

		const first = await logs.read("job", 0);
		const second = await logs.read("job", first.next);

		expect(first).toEqual({ lines: ["line 1", "line 2"], next: 14 });
		expect(second).toEqual({ lines: ["line 3"], next: 21 });
	});

	test("answers a line longer than maxReadBytes in pieces, so a read always gets on", async () => {
		const logs = jobLogs(data, { maxReadBytes: 4 });
		await writeFile(await logs.logFile("job"), "abcdefg\n");

		const first = await logs.read("job", 0);

		expect(first).toEqual({ lines: ["abcd"], next: 4 });
		expect(await logs.read("job", first.next)).toEqual({
			lines: ["efg"],
			next: 8,
		});
	});

	test("cuts a long line between characters, never in one", async () => {
		const logs = jobLogs(data, { maxReadBytes: 4 });
		// "✓" is three bytes, so the first read ends in its middle.
		await writeFile(await logs.logFile("job"), "ab✓cd\n");

		const first = await logs.read("job", 0);
		const second = await logs.read("job", first.next);
		const third = await logs.read("job", second.next);

		expect([first, second, third]).toEqual([
			{ lines: ["ab"], next: 2 },
			{ lines: ["✓c"], next: 6 },
			{ lines: ["d"], next: 8 },
		]);
	});

	test("answers no lines for a log not written yet, or deleted", async () => {
		expect(await jobLogs(data).read("job", 0)).toEqual({ lines: [], next: 0 });
	});

	test("refuses a job name that is no plain file name", async () => {
		await expect(jobLogs(data).read("../settings", 0)).rejects.toThrow(
			/not a job name/,
		);
	});
});
