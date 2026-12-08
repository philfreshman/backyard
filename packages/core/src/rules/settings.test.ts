import { describe, expect, test } from "vite-plus/test";
import { settingsSchema } from "./settings.ts";

describe("settingsSchema", () => {
	test("fills in every default: capacity's, and logs kept for 30 days", () => {
		expect(settingsSchema.parse({})).toEqual({
			capacity: { maxParallelJobs: 3, whenFull: "offline", maxTotalJobs: 6 },
			logs: { keepDays: 30 },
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
	])("%s", (_name, settings) => {
		expect(settingsSchema.safeParse(settings).success).toBe(false);
	});
});
