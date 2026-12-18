import { describe, expect, test } from "vite-plus/test";
import {
	FakeJobFolders,
	FakeJobLogs,
	MemoryStore,
	MemoryTokens,
} from "./fake.ts";

describe("MemoryStore", () => {
	test("answers what it was given, then what was saved", async () => {
		const store = new MemoryStore({ repos: ["me/app"] });
		expect(await store.load()).toEqual({ value: { repos: ["me/app"] } });

		await store.save({ repos: [] });

		expect(await store.load()).toEqual({ value: { repos: [] } });
		expect(store.value).toEqual({ repos: [] });
	});

	test("a change to a loaded value is not saved, as with a file", async () => {
		const store = new MemoryStore({ repos: ["me/app"] });

		(await store.load()).value.repos.push("me/site");

		expect(store.value).toEqual({ repos: ["me/app"] });
	});
});

describe("MemoryTokens", () => {
	test("sets, reads and forgets a token, which a test can read too", async () => {
		const tokens = new MemoryTokens({ runnerStatus: "status-token" });

		await tokens.set("app", "app-token");
		expect(await tokens.get("app")).toBe("app-token");
		expect(tokens.tokens.get("runnerStatus")).toBe("status-token");

		await tokens.delete("app");
		expect(await tokens.get("app")).toBeUndefined();
	});
});

describe("FakeJobFolders", () => {
	test("makes, refuses twice, measures and deletes a job's folder", async () => {
		const folders = new FakeJobFolders();

		expect(await folders.create("backyard-1")).toBe(
			"/data/job-folders/backyard-1",
		);
		await expect(folders.create("backyard-1")).rejects.toThrow();
		folders.sizes.set("backyard-1", 5_000);
		expect(await folders.size("backyard-1")).toBe(5_000);

		await folders.remove("backyard-1");
		expect(folders.folders).toEqual(new Set());
	});

	test("deletes the leftovers of jobs that no longer run", async () => {
		const folders = new FakeJobFolders();
		await folders.create("backyard-1");
		await folders.create("backyard-2");

		expect(await folders.removeLeftovers(new Set(["backyard-2"]))).toEqual([
			"backyard-1",
		]);
		expect(folders.folders).toEqual(new Set(["backyard-2"]));
	});

	test("a copy learns the job's page and ends with what the test set", async () => {
		const folders = new FakeJobFolders();
		folders.skippedPages = 3;
		const copy = folders.copyLog("backyard-1", "/data/logs/backyard-1.log");

		copy.setJobRecord("22222222-2222-2222-2222-222222222222");

		expect(folders.copies.get("backyard-1")).toEqual({
			logFile: "/data/logs/backyard-1.log",
			record: "22222222-2222-2222-2222-222222222222",
			finished: false,
		});
		expect(await copy.finish()).toEqual({
			bytes: 0,
			skippedPages: 3,
			truncated: false,
			refused: false,
		});
		expect(folders.copies.get("backyard-1")?.finished).toBe(true);
	});
});

describe("FakeJobLogs", () => {
	test("answers a log file per job and deletes the ones it was told are old", async () => {
		const logs = new FakeJobLogs();
		expect(await logs.logFile("backyard-1")).toBe("/data/logs/backyard-1.log");

		logs.old = ["/data/logs/backyard-1.log"];
		expect(await logs.deleteOlderThan()).toEqual(["/data/logs/backyard-1.log"]);
	});

	test("reads a log as the real job logs do: whole lines, a long line in pieces, at most maxReadBytes at a time", async () => {
		const logs = new FakeJobLogs({ maxReadBytes: 6 });
		logs.written.set("backyard-1", "\uFEFFab\ncdefghij\nk");

		expect(await logs.read("backyard-1", 0)).toEqual({
			lines: ["\uFEFFab"],
			next: 6,
		});
		expect(await logs.read("backyard-1", 6)).toEqual({
			lines: ["cdefgh"],
			next: 12,
		});
		expect(await logs.read("backyard-1", 12)).toEqual({
			lines: ["ij"],
			next: 15,
		});
		expect(await logs.read("backyard-1", 15)).toEqual({ lines: [], next: 15 });
	});
});
