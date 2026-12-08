import { describe, expect, test } from "vite-plus/test";
import {
	acceptsWork,
	type CapacitySettings,
	capacitySettingsFields,
	capacitySettingsSchema,
	hasFreeSlot,
} from "./capacity.ts";

const offline: CapacitySettings = {
	maxParallelJobs: 3,
	whenFull: "offline",
	maxTotalJobs: 6,
};

const queue: CapacitySettings = { ...offline, whenFull: "queue" };

describe("capacitySettingsSchema", () => {
	test("fills in the defaults: 3 parallel jobs, Offline, 6 in total", () => {
		expect(capacitySettingsSchema.parse({})).toEqual({
			maxParallelJobs: 3,
			whenFull: "offline",
			maxTotalJobs: 6,
		});
	});

	test("keeps the values it is given", () => {
		expect(
			capacitySettingsSchema.parse({
				maxParallelJobs: 2,
				whenFull: "queue",
				maxTotalJobs: 5,
			}),
		).toEqual({ maxParallelJobs: 2, whenFull: "queue", maxTotalJobs: 5 });
	});

	test.each([
		["zero parallel jobs", { maxParallelJobs: 0 }],
		["a fraction of a job", { maxParallelJobs: 1.5 }],
		["zero total jobs", { maxTotalJobs: 0 }],
		["an unknown mode", { whenFull: "wait" }],
	])("refuses %s", (_name, settings) => {
		expect(capacitySettingsSchema.safeParse(settings).success).toBe(false);
	});

	test("refuses fewer total jobs than parallel jobs in Queue mode", () => {
		const result = capacitySettingsSchema.safeParse({
			maxParallelJobs: 4,
			whenFull: "queue",
			maxTotalJobs: 3,
		});
		expect(result.success).toBe(false);
	});

	test("accepts as many total jobs as parallel jobs in Queue mode", () => {
		const result = capacitySettingsSchema.safeParse({
			maxParallelJobs: 3,
			whenFull: "queue",
			maxTotalJobs: 3,
		});
		expect(result.success).toBe(true);
	});

	test("ignores max total jobs in Offline mode", () => {
		const result = capacitySettingsSchema.safeParse({
			maxParallelJobs: 8,
			whenFull: "offline",
			maxTotalJobs: 6,
		});
		expect(result.success).toBe(true);
	});
});

describe("acceptsWork", () => {
	describe("in Offline mode the limit is max parallel jobs", () => {
		test("accepts below the limit", () => {
			expect(acceptsWork({ running: 2, waiting: 0 }, offline)).toBe(true);
		});

		test("counts waiting jobs towards the limit", () => {
			expect(acceptsWork({ running: 1, waiting: 1 }, offline)).toBe(true);
			expect(acceptsWork({ running: 1, waiting: 2 }, offline)).toBe(false);
		});

		test("refuses at the limit", () => {
			expect(acceptsWork({ running: 3, waiting: 0 }, offline)).toBe(false);
		});

		test("refuses above the limit, for example after an overshoot", () => {
			expect(acceptsWork({ running: 3, waiting: 2 }, offline)).toBe(false);
		});

		test("ignores max total jobs", () => {
			const settings = { ...offline, maxTotalJobs: 100 };
			expect(acceptsWork({ running: 3, waiting: 0 }, settings)).toBe(false);
		});
	});

	describe("in Queue mode the limit is max total jobs", () => {
		test("accepts while every slot is busy and the queue has room", () => {
			expect(acceptsWork({ running: 3, waiting: 2 }, queue)).toBe(true);
		});

		test("refuses at the limit", () => {
			expect(acceptsWork({ running: 3, waiting: 3 }, queue)).toBe(false);
		});

		test("refuses above the limit, for example after the limit was lowered", () => {
			expect(acceptsWork({ running: 3, waiting: 5 }, queue)).toBe(false);
		});
	});
});

describe("hasFreeSlot", () => {
	test("is true while fewer jobs run than max parallel jobs", () => {
		expect(hasFreeSlot(2, offline)).toBe(true);
	});

	test("is false once max parallel jobs run", () => {
		expect(hasFreeSlot(3, offline)).toBe(false);
	});

	test("is false above the limit, for example after the limit was lowered", () => {
		expect(hasFreeSlot(4, offline)).toBe(false);
	});

	test("does not depend on the mode", () => {
		expect(hasFreeSlot(3, queue)).toBe(false);
		expect(hasFreeSlot(2, queue)).toBe(true);
	});
});

describe("capacitySettingsFields", () => {
	test("reads a change to some settings without filling in defaults", () => {
		expect(
			capacitySettingsFields.partial().parse({ maxParallelJobs: 5 }),
		).toEqual({ maxParallelJobs: 5 });
	});

	test("refuses a bad value in a change", () => {
		const change = capacitySettingsFields.partial().safeParse({
			maxTotalJobs: 0,
		});
		expect(change.success).toBe(false);
	});

	test("leaves the check across settings to capacitySettingsSchema, after the change is merged", () => {
		const stored = capacitySettingsSchema.parse({ whenFull: "queue" });
		const change = capacitySettingsFields
			.partial()
			.parse({ maxParallelJobs: 8 });
		expect(
			capacitySettingsSchema.safeParse({ ...stored, ...change }).success,
		).toBe(false);
	});
});
