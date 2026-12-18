import * as z from "zod";
import { capacitySettingsFields, capacitySettingsSchema } from "./capacity.ts";
import { countSchema } from "./counts.ts";
import { describeIssues } from "./issues.ts";

/**
 * Each app setting on its own, without its default. Start at login is not
 * one of them: macOS keeps it, as the app's login item.
 */
const appFields = z.object({
	/** Keep the Mac awake while the app has accepted jobs (#37). */
	keepAwake: z.boolean(),
	/** Before quitting, send the jobs waiting for the Mac to GitHub (#37). */
	drainOnQuit: z.boolean(),
	/** Show the menu bar icon (#38). */
	menuBarIcon: z.boolean(),
	/**
	 * What the menu bar icon shows next to it: nothing, the number of
	 * running jobs, or the running and the waiting ones (#38).
	 */
	menuBarShows: z.enum(["icon", "running", "running-waiting"]),
});

/** Each GitHub setting on its own, without its default. */
const githubFields = z.object({
	/**
	 * Seconds between two polls of GitHub for waiting jobs; longer while the
	 * API budget runs low (`nextRoundDelay`).
	 */
	pollSeconds: countSchema(),
});

/** Each log setting on its own, without its default. */
const logsFields = z.object({
	/** Job logs older than this many days are deleted. */
	keepDays: countSchema(),
	/** The copy of a job's log stops at this size. */
	maxCopyMegabytes: countSchema(),
	/**
	 * A job whose `_diag` folder grows beyond this is stopped: the job writes
	 * that folder on the Mac's disk.
	 */
	maxJobFolderMegabytes: countSchema(),
});

/**
 * Every setting of the app, with its defaults, as `settings.json` holds them
 * (see "Storage" in docs/storage.md). A setting is added here, with a
 * default, by the change that first uses it, so a settings file written
 * before still reads: the setting it lacks gets its default. It is added to
 * its group's fields above too, so `settingsChangeSchema` can change it.
 */
export const settingsSchema = z.object({
	capacity: capacitySettingsSchema.prefault({}),
	app: z
		.object({
			keepAwake: appFields.shape.keepAwake.default(true),
			drainOnQuit: appFields.shape.drainOnQuit.default(true),
			menuBarIcon: appFields.shape.menuBarIcon.default(false),
			menuBarShows: appFields.shape.menuBarShows.default("running"),
		})
		.prefault({}),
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
	app: appFields.strict().partial().optional(),
	github: githubFields.strict().partial().optional(),
	logs: logsFields.strict().partial().optional(),
});

export type SettingsChange = z.infer<typeof settingsChangeSchema>;

/**
 * `settings` with `change` applied, or why the result is invalid, such as
 * max total jobs below max parallel jobs in Queue mode, as one line for me.
 */
export function changeSettings(
	settings: Settings,
	change: SettingsChange,
): { ok: true; settings: Settings } | { ok: false; message: string } {
	const result = settingsSchema.safeParse({
		capacity: { ...settings.capacity, ...change.capacity },
		app: { ...settings.app, ...change.app },
		github: { ...settings.github, ...change.github },
		logs: { ...settings.logs, ...change.logs },
	});
	return result.success
		? { ok: true, settings: result.data }
		: { ok: false, message: describeIssues(result.error) };
}
