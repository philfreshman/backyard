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
