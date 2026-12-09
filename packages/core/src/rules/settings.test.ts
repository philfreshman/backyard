import { describe, expect, test } from "vite-plus/test";
import { settingsSchema } from "./settings.ts";

describe("settingsSchema", () => {
	test("fills in every default: capacity's, a poll every 2 s, and the log limits", () => {
		expect(settingsSchema.parse({})).toEqual({
			capacity: { maxParallelJobs: 3, whenFull: "offline", maxTotalJobs: 6 },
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
