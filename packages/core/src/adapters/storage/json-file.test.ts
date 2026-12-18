import { link, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, test } from "vite-plus/test";
import type { Settings } from "../../rules/settings.ts";
import { NodeFiles } from "../gates/node-files.ts";
import { reposFile, settingsFile } from "./json-file.ts";

const defaults: Settings = {
	capacity: { maxParallelJobs: 3, whenFull: "offline", maxTotalJobs: 6 },
	app: {
		keepAwake: true,
		drainOnQuit: true,
		menuBarIcon: false,
		menuBarShows: "running",
	},
	github: { pollSeconds: 2 },
	logs: { keepDays: 30, maxCopyMegabytes: 100, maxJobFolderMegabytes: 1024 },
};

let folder: string;
const files = new NodeFiles();

beforeEach(async () => {
	folder = await mkdtemp(join(tmpdir(), "backyard-storage-"));
});

afterEach(async () => {
	await rm(folder, { recursive: true, force: true });
});

describe("settingsFile", () => {
	test("answers the defaults when there is no settings file yet", async () => {
		const settings = settingsFile(folder, files);

		expect(await settings.load()).toEqual({ value: defaults });
	});

	test("reads back what it saved", async () => {
		const changed = {
			capacity: { maxParallelJobs: 2, whenFull: "queue", maxTotalJobs: 4 },
			app: {
				keepAwake: false,
				drainOnQuit: false,
				menuBarIcon: true,
				menuBarShows: "running-waiting",
			},
			github: { pollSeconds: 5 },
			logs: { keepDays: 7, maxCopyMegabytes: 10, maxJobFolderMegabytes: 50 },
		} as const;
		await settingsFile(folder, files).save(changed);

		expect(await settingsFile(folder, files).load()).toEqual({
			value: changed,
		});
	});

	test.each([
		["is not JSON", '{"capacity": {'],
		["is empty", ""],
		["is in an old format", '{"capacity": {"whenFull": "sometimes"}}'],
	])(
		"falls back to the defaults when the file %s, and keeps it as a backup",
		async (_name, text) => {
			await writeFile(join(folder, "settings.json"), text);
			const settings = settingsFile(folder, files);

			const loaded = await settings.load();

			expect(loaded.value).toEqual(defaults);
			expect(loaded.backup).toMatch(/\/settings-broken-[^/]+\.json$/);
			expect(await readFile(loaded.backup ?? "", "utf8")).toBe(text);
			expect(await settings.load()).toEqual({ value: defaults });
		},
	);

	test("replaces the file rather than writing into it, so a crash cannot leave half of it", async () => {
		const settings = settingsFile(folder, files);
		await settings.save(defaults);
		const before = await readFile(join(folder, "settings.json"), "utf8");
		// A second name for the file as it is: writing into the file would
		// change what it reads too.
		await link(join(folder, "settings.json"), join(folder, "before"));

		await settings.save({
			...defaults,
			logs: { ...defaults.logs, keepDays: 1 },
		});

		expect(await readFile(join(folder, "before"), "utf8")).toBe(before);
		expect((await settings.load()).value.logs.keepDays).toBe(1);
	});

	test("saves made at the same time land one after the other", async () => {
		const settings = settingsFile(folder, files);
		const saves = [1, 2, 3, 4, 5].map((keepDays) =>
			settings.save({ ...defaults, logs: { ...defaults.logs, keepDays } }),
		);

		await Promise.all(saves);

		expect((await settings.load()).value.logs.keepDays).toBe(5);
	});

	test("a load answers what the saves started before it saved", async () => {
		const settings = settingsFile(folder, files);

		void settings.save({
			...defaults,
			logs: { ...defaults.logs, keepDays: 9 },
		});

		expect((await settings.load()).value.logs.keepDays).toBe(9);
	});

	test("refuses to save settings that it could not read back, and keeps the file", async () => {
		const settings = settingsFile(folder, files);
		await settings.save(defaults);
		const fewerTotal = {
			...defaults,
			capacity: { maxParallelJobs: 4, whenFull: "queue", maxTotalJobs: 3 },
		} as const;

		await expect(settings.save(fewerTotal)).rejects.toThrow(/Max total jobs/);

		expect(await settings.load()).toEqual({ value: defaults });
	});

	test("two loads of a broken file at the same time both answer the defaults, and one keeps the backup", async () => {
		await writeFile(join(folder, "settings.json"), "{");
		const settings = settingsFile(folder, files);

		const loads = await Promise.all([settings.load(), settings.load()]);

		expect(loads.map((loaded) => loaded.value)).toEqual([defaults, defaults]);
		expect(loads.filter((loaded) => loaded.backup)).toHaveLength(1);
	});
});

describe("reposFile", () => {
	test("holds no repo until one is saved", async () => {
		expect(await reposFile(folder, files).load()).toEqual({
			value: { repos: [] },
		});
	});

	test("reads back each repo with its paused and Docker access switches", async () => {
		const list = {
			repos: [
				{ name: "me/app", paused: false, dockerAccess: true },
				{ name: "me/site.io", paused: true, dockerAccess: false },
			],
		};
		await reposFile(folder, files).save(list);

		expect(await reposFile(folder, files).load()).toEqual({ value: list });
	});

	test.each(["../me", "me/..", "me/app/../../x", "me"])(
		"does not read the name %s, which is no repo or leaves its folder",
		async (name) => {
			const repo = { name, paused: false, dockerAccess: false };
			await writeFile(
				join(folder, "repos.json"),
				JSON.stringify({ repos: [repo] }),
			);

			const loaded = await reposFile(folder, files).load();

			expect(loaded.value).toEqual({ repos: [] });
			expect(loaded.backup).toMatch(/\/repos-broken-[^/]+\.json$/);
		},
	);
});
