import * as z from "zod";
import { capacitySettingsSchema } from "./capacity.ts";

/**
 * Every setting of the app, with its defaults, as `settings.json` holds them
 * (see "Storage" in docs/overview.md). A setting is added here, with a
 * default, by the change that first uses it, so a settings file written
 * before still reads: the setting it lacks gets its default.
 */
export const settingsSchema = z.object({
	capacity: capacitySettingsSchema.prefault({}),
	logs: z
		.object({
			/** Job logs older than this many days are deleted. */
			keepDays: z.int().min(1).default(30),
		})
		.prefault({}),
});

export type Settings = z.infer<typeof settingsSchema>;
