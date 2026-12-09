import {
	mkdir,
	mkdtemp,
	readdir,
	rm,
	symlink,
	writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, test } from "vite-plus/test";
import { jobFolders } from "./job-folders.ts";

let data: string;

beforeEach(async () => {
	data = await mkdtemp(join(tmpdir(), "backyard-job-folders-"));
});

afterEach(async () => {
	await rm(data, { recursive: true, force: true });
});

describe("jobFolders", () => {
	test("makes an empty folder for a job in job-folders, and deletes it", async () => {
		const folders = jobFolders(data);

		const path = await folders.create("backyard-0a1b2c3d");

		expect(path).toBe(join(data, "job-folders", "backyard-0a1b2c3d"));
		expect(await readdir(path)).toEqual([]);
		await writeFile(join(path, "Runner_1.log"), "trace");
		await folders.remove("backyard-0a1b2c3d");
		expect(await readdir(join(data, "job-folders"))).toEqual([]);
	});

	test("deleting a folder that is gone already is no error", async () => {
		await expect(
			jobFolders(data).remove("backyard-0a1b2c3d"),
		).resolves.toBeUndefined();
	});

	test("refuses a folder that exists already, so a job never gets another's files", async () => {
		const folders = jobFolders(data);
		await folders.create("backyard-0a1b2c3d");

		await expect(folders.create("backyard-0a1b2c3d")).rejects.toThrow();
	});

	test.each(["../settings", "backyard-a/b", "other", "backyard-.."])(
		"refuses the job name %j",
		async (name) => {
			await expect(jobFolders(data).create(name)).rejects.toThrow(
				/not a job name/,
			);
		},
	);

	test("deletes the leftover folders of jobs that no longer run, and nothing else", async () => {
		const folders = jobFolders(data);
		await folders.create("backyard-running");
		await folders.create("backyard-left");
		await writeFile(join(data, "job-folders", "backyard-left", "x"), "x");
		await writeFile(join(data, "job-folders", ".DS_Store"), "");
		await mkdir(join(data, "job-folders", "mine"));

		const removed = await folders.removeLeftovers(
			new Set(["backyard-running"]),
		);

		expect(removed).toEqual(["backyard-left"]);
		expect((await readdir(join(data, "job-folders"))).toSorted()).toEqual([
			".DS_Store",
			"backyard-running",
			"mine",
		]);
	});

	test("has no leftovers before the first job", async () => {
		expect(await jobFolders(data).removeLeftovers(new Set())).toEqual([]);
	});

	test("measures a job's folder without following its links", async () => {
		const folders = jobFolders(data);
		const path = await folders.create("backyard-0a1b2c3d");
		await mkdir(join(path, "pages"));
		await writeFile(join(path, "pages", "a.log"), "x".repeat(1000));
		await writeFile(join(path, "Runner_1.log"), "x".repeat(500));
		const big = join(data, "big");
		await writeFile(big, "x".repeat(100_000));
		await symlink(big, join(path, "link"));
		await symlink(data, join(path, "pages", "folder-link"));

		const size = await folders.size("backyard-0a1b2c3d");

		expect(size).toBeGreaterThanOrEqual(1500);
		expect(size).toBeLessThan(100_000);
	});

	test("counts a folder with too many entries as over any limit", async () => {
		const folders = jobFolders(data, { maxEntries: 10 });
		const path = await folders.create("backyard-0a1b2c3d");
		for (let index = 0; index < 11; index++) {
			await writeFile(join(path, `file-${index}`), "");
		}

		expect(await folders.size("backyard-0a1b2c3d")).toBe(
			Number.POSITIVE_INFINITY,
		);
	});
});
