import * as z from "zod";
import { capacitySettingsFields, capacitySettingsSchema } from "./capacity.ts";

/** Each GitHub setting on its own, without its default. */
const githubFields = z.object({
	/**
	 * Seconds between two polls of GitHub for waiting jobs; longer while the
	 * API budget runs low (`nextRoundDelay`).
	 */
	pollSeconds: z.int().min(1),
});

/** Each log setting on its own, without its default. */
const logsFields = z.object({
	/** Job logs older than this many days are deleted. */
	keepDays: z.int().min(1),
	/** The copy of a job's log stops at this size. */
	maxCopyMegabytes: z.int().min(1),
	/**
	 * A job whose `_diag` folder grows beyond this is stopped: the job writes
	 * that folder on the Mac's disk.
	 */
	maxJobFolderMegabytes: z.int().min(1),
});

/**
 * Every setting of the app, with its defaults, as `settings.json` holds them
 * (see "Storage" in docs/overview.md). A setting is added here, with a
 * default, by the change that first uses it, so a settings file written
 * before still reads: the setting it lacks gets its default. It is added to
 * its group's fields above too, so `settingsChangeSchema` can change it.
 */
export const settingsSchema = z.object({
	capacity: capacitySettingsSchema.prefault({}),
	github: z
		.object({ pollSeconds: githubFields.shape.pollSeconds.default(2) })
		.prefault({}),
	logs: z
		.object({
			keepDays: logsFields.shape.keepDays.default(30),
			maxCopyMegabytes: logsFields.shape.maxCopyMegabytes.default(100),
			maxJobFolderMegabytes:
				logsFields.shape.maxJobFolderMegabytes.default(1024),
		})
		.prefault({}),
});

export type Settings = z.infer<typeof settingsSchema>;

/**
 * A change to some settings, as the window and the CLI send it: any group,
 * and in it any setting. A setting it does not know is refused, so a typo
 * does not pass as no change.
 */
export const settingsChangeSchema = z.strictObject({
	capacity: capacitySettingsFields.strict().partial().optional(),
	github: githubFields.strict().partial().optional(),
	logs: logsFields.strict().partial().optional(),
});

export type SettingsChange = z.infer<typeof settingsChangeSchema>;

/**
 * `settings` with `change` applied, or the issues that make the result
 * invalid, such as max total jobs below max parallel jobs in Queue mode.
 */
export function changeSettings(
	settings: Settings,
	change: SettingsChange,
): z.ZodSafeParseResult<Settings> {
	return settingsSchema.safeParse({
		capacity: { ...settings.capacity, ...change.capacity },
		github: { ...settings.github, ...change.github },
		logs: { ...settings.logs, ...change.logs },
	});
}
