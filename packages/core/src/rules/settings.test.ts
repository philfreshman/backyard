import { describe, expect, test } from "vite-plus/test";
import { describeIssues } from "./issues.ts";
import {
	changeSettings,
	settingsChangeSchema,
	settingsSchema,
} from "./settings.ts";

describe("settingsSchema", () => {
	test("fills in every default: capacity's, keep awake and drain on quit but no menu bar icon (showing the running count once on), a poll every 2 s, and the log limits", () => {
		expect(settingsSchema.parse({})).toEqual({
			capacity: { maxParallelJobs: 3, whenFull: "offline", maxTotalJobs: 6 },
			app: {
				keepAwake: true,
				drainOnQuit: true,
				menuBarIcon: false,
				menuBarShows: "running",
			},
			github: { pollSeconds: 2 },
			logs: {
				keepDays: 30,
				maxCopyMegabytes: 100,
				maxJobFolderMegabytes: 1024,
			},
		});
	});

	test("reads a settings file written before the polling and log limits", () => {
		expect(settingsSchema.parse({ logs: { keepDays: 7 } })).toMatchObject({
			github: { pollSeconds: 2 },
			logs: { keepDays: 7, maxCopyMegabytes: 100, maxJobFolderMegabytes: 1024 },
		});
	});
});

describe("settingsSchema refuses", () => {
	test.each([
		[
			"fewer total than parallel jobs in Queue mode",
			{
				capacity: { whenFull: "queue", maxParallelJobs: 4, maxTotalJobs: 3 },
			},
		],
		["keeping logs for no day", { logs: { keepDays: 0 } }],
		["a fraction of a day", { logs: { keepDays: 1.5 } }],
		["polling more often than every second", { github: { pollSeconds: 0 } }],
		["an empty log copy", { logs: { maxCopyMegabytes: 0 } }],
		["an empty job folder", { logs: { maxJobFolderMegabytes: 0 } }],
	])("%s", (_name, settings) => {
		expect(settingsSchema.safeParse(settings).success).toBe(false);
	});
});

describe("settingsChangeSchema", () => {
	test("reads a change to some settings of some groups", () => {
		const change = {
			capacity: { maxParallelJobs: 2 },
			app: { drainOnQuit: false },
			logs: { keepDays: 7 },
		};

		expect(settingsChangeSchema.parse(change)).toEqual(change);
	});

	test.each([
		["a group that does not exist", { network: {} }],
		["a misspelt setting", { capacity: { maxParalelJobs: 2 } }],
		["a setting out of range", { github: { pollSeconds: 0 } }],
		["a switch that is not on or off", { app: { keepAwake: "yes" } }],
		["a menu bar title it does not know", { app: { menuBarShows: "all" } }],
	])("refuses %s", (_name, change) => {
		expect(settingsChangeSchema.safeParse(change).success).toBe(false);
	});
});

describe("settingsChangeSchema says plainly what a number must be", () => {
	test.each([
		[
			{ capacity: { maxParallelJobs: 0 } },
			"capacity.maxParallelJobs: Must be at least 1",
		],
		[{ logs: { keepDays: -3 } }, "logs.keepDays: Must be at least 1"],
		[
			{ github: { pollSeconds: 1.5 } },
			"github.pollSeconds: Must be a whole number",
		],
	])("%j", (change, message) => {
		const { error } = settingsChangeSchema.safeParse(change);

		expect(error && describeIssues(error)).toBe(message);
	});
});

describe("changeSettings", () => {
	test("turns one app setting off and keeps the others", () => {
		const settings = settingsSchema.parse({ app: { menuBarIcon: true } });

		const changed = changeSettings(settings, { app: { keepAwake: false } });

		expect(changed).toMatchObject({
			ok: true,
			settings: {
				app: {
					keepAwake: false,
					drainOnQuit: true,
					menuBarIcon: true,
					menuBarShows: "running",
				},
			},
		});
	});
});
