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
	github: z
		.object({
			/**
			 * Seconds between two polls of GitHub for waiting jobs; longer
			 * while the API budget runs low (`nextRoundDelay`).
			 */
			pollSeconds: z.int().min(1).default(2),
		})
		.prefault({}),
	logs: z
		.object({
			/** Job logs older than this many days are deleted. */
			keepDays: z.int().min(1).default(30),
			/** The copy of a job's log stops at this size. */
			maxCopyMegabytes: z.int().min(1).default(100),
			/**
			 * A job whose `_diag` folder grows beyond this is stopped: the job
			 * writes that folder on the Mac's disk.
			 */
			maxJobFolderMegabytes: z.int().min(1).default(1024),
		})
		.prefault({}),
});

export type Settings = z.infer<typeof settingsSchema>;
