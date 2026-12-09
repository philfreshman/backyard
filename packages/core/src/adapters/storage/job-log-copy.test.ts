import { execFileSync } from "node:child_process";
import {
	appendFile,
	mkdir,
	mkdtemp,
	open,
	readFile,
	rm,
	symlink,
	writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, test } from "vite-plus/test";
import { jobFolders } from "./job-folders.ts";
import type { LogCopyOptions } from "./job-log-copy.ts";

const TIMELINE = "11111111-1111-1111-1111-111111111111";
const JOB = "22222222-2222-2222-2222-222222222222";
const STEP = "33333333-3333-3333-3333-333333333333";
const BOM = "﻿";
const NAME = "backyard-0a1b2c3d";

let data: string;
let pages: string;
let log: string;

beforeEach(async () => {
	data = await mkdtemp(join(tmpdir(), "backyard-log-copy-"));
	const folder = await jobFolders(data).create(NAME);
	pages = join(folder, "pages");
	await mkdir(pages);
	log = join(data, "copy.log");
});

afterEach(async () => {
	await rm(data, { recursive: true, force: true });
});

/** The path of a runner's log page: `<timeline>_<record>_<n>.log`. */
function page(record: string, number = 1): string {
	return join(pages, `${TIMELINE}_${record}_${number}.log`);
}

function copy(options: Partial<LogCopyOptions> = {}) {
	return jobFolders(data).copyLog(NAME, log, {
		maxBytes: 1_000_000,
		intervalMs: 5,
		...options,
	});
}

/** Waits until `check` holds, for at most two seconds. */
async function until(check: () => Promise<boolean>): Promise<void> {
	const deadline = Date.now() + 2_000;
	while (!(await check())) {
		if (Date.now() > deadline) throw new Error("Timed out");
		await new Promise((resolve) => setTimeout(resolve, 5));
	}
}

const copied = () => readFile(log, "utf8").catch(() => "");

describe("copyLog", () => {
	test("copies the job's page without its byte order mark, and no step's page", async () => {
		await writeFile(page(JOB), `${BOM}line 1\n`);
		await writeFile(page(STEP), `${BOM}step output\n`);
		const running = copy();
		running.setJobRecord(JOB);
		await until(async () => (await copied()) === "line 1\n");
		await appendFile(page(JOB), "line 2\n");

		expect(await running.finish()).toEqual({
			bytes: 14,
			skippedPages: 0,
			truncated: false,
			refused: false,
		});
		expect(await copied()).toBe("line 1\nline 2\n");
	});

	test("keeps reading a page the runner has deleted", async () => {
		const runner = await open(page(JOB), "w");
		await runner.write(`${BOM}before\n`);
		const running = copy();
		running.setJobRecord(JOB);
		await until(async () => (await copied()) === "before\n");

		await rm(page(JOB));
		await runner.write("after\n");
		await runner.close();

		await running.finish();
		expect(await copied()).toBe("before\nafter\n");
	});

	test("copies the pages of a long job one after the other", async () => {
		await writeFile(page(JOB, 2), `${BOM}second\n`);
		await writeFile(page(JOB, 1), `${BOM}first\n`);
		const running = copy();
		running.setJobRecord(JOB);

		await running.finish();
		expect(await copied()).toBe("first\nsecond\n");
	});

	test("copies nothing while it does not know the job's page", async () => {
		await writeFile(page(JOB), `${BOM}line\n`);

		await copy().finish();
		expect(await copied()).toBe("");
	});

	test("skips a page that is a link, so it never reads the Mac's files", async () => {
		const secret = join(data, "secret");
		await writeFile(secret, "secret\n");
		await symlink(secret, page(JOB));
		const running = copy();
		running.setJobRecord(JOB);

		await running.finish();
		expect(await copied()).toBe("");
	});

	test("skips a page that is a FIFO without waiting for a writer", async () => {
		execFileSync("mkfifo", [page(JOB)]);
		await writeFile(page(JOB, 2), `${BOM}line\n`);
		const running = copy();
		running.setJobRecord(JOB);

		await running.finish();
		expect(await copied()).toBe("line\n");
	});

	test("refuses the pages folder for the rest of the job once it is a link", async () => {
		const elsewhere = join(data, "elsewhere");
		await mkdir(elsewhere);
		await writeFile(join(elsewhere, `${TIMELINE}_${JOB}_1.log`), "secret\n");
		await rm(pages, { recursive: true });
		await symlink(elsewhere, pages);
		const running = copy();
		running.setJobRecord(JOB);

		expect(await running.finish()).toMatchObject({ bytes: 0, refused: true });
		expect(await copied()).toBe("");
	});

	test("opens at most maxPages pages and counts the ones it ignored", async () => {
		for (const number of [1, 2, 3, 4]) {
			await writeFile(page(JOB, number), `${BOM}page ${number}\n`);
		}
		const running = copy({ maxPages: 2 });
		running.setJobRecord(JOB);

		expect(await running.finish()).toMatchObject({ skippedPages: 2 });
		expect(await copied()).toBe("page 1\npage 2\n");
	});

	test("splits a line longer than 64 KB into 64 KB pieces", async () => {
		await writeFile(page(JOB), `${BOM}${"a".repeat(150_000)}\nshort\n`);
		const running = copy();
		running.setJobRecord(JOB);

		await running.finish();
		const lines = (await copied()).split("\n").map((line) => line.length);
		expect(lines).toEqual([65_536, 65_536, 18_928, 5, 0]);
	});

	test("does not split a character that takes more than one byte", async () => {
		// "é" takes two bytes, so byte 65,536 is the middle of one.
		await writeFile(page(JOB), `${BOM}a${"é".repeat(40_000)}\n`);
		const running = copy();
		running.setJobRecord(JOB);

		await running.finish();
		const [first = "", second = ""] = (await copied()).split("\n");
		expect(first).toBe(`a${"é".repeat(32_767)}`);
		expect(second).toBe("é".repeat(40_000 - 32_767));
	});

	test("stops copying at maxBytes and says so in the copy", async () => {
		await writeFile(page(JOB), `${BOM}${"x".repeat(1_000)}\n`);
		const running = copy({ maxBytes: 100 });
		running.setJobRecord(JOB);

		expect(await running.finish()).toMatchObject({
			bytes: 100,
			truncated: true,
		});
		const text = await copied();
		expect(text.startsWith(`${"x".repeat(100)}\n`)).toBe(true);
		expect(text).toMatch(/stopped copying this log/);
	});
});
