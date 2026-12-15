import * as z from "zod";
import { countSchema } from "./counts.ts";

/**
 * Each capacity setting on its own, without defaults or the check across
 * settings. `.partial()` of it reads a change to some settings; merge the
 * change with the stored settings and parse the result with
 * `capacitySettingsSchema`. (`.partial()` of a schema with defaults would fill
 * in the missing settings, and zod refuses it on a refined schema.)
 */
export const capacitySettingsFields = z.object({
	/** At most this many job containers run at once. */
	maxParallelJobs: countSchema(),
	/**
	 * What happens when every slot is busy: `offline` sends new work to
	 * GitHub, `queue` lets it wait for the Mac up to `maxTotalJobs`.
	 */
	whenFull: z.enum(["offline", "queue"]),
	/** Running plus waiting jobs, in Queue mode only. */
	maxTotalJobs: countSchema(),
});

const { maxParallelJobs, whenFull, maxTotalJobs } =
	capacitySettingsFields.shape;

/**
 * The capacity settings, with their defaults. See "Capacity settings" in
 * docs/app.md. To nest it with defaults, use `.prefault({})`: zod 4's
 * `.default({})` returns `{}` as it is, without the defaults inside.
 */
export const capacitySettingsSchema = z
	.object({
		maxParallelJobs: maxParallelJobs.default(3),
		whenFull: whenFull.default("offline"),
		maxTotalJobs: maxTotalJobs.default(6),
	})
	.refine(
		(settings) =>
			settings.whenFull === "offline" ||
			settings.maxTotalJobs >= settings.maxParallelJobs,
		{
			message: "Max total jobs must be at least max parallel jobs",
			path: ["maxTotalJobs"],
		},
	);

export type CapacitySettings = z.infer<typeof capacitySettingsSchema>;

/**
 * The jobs the Mac holds: job containers, and queued jobs no runner was started
 * for. Built by `jobLoad`, which counts each job once.
 */
export interface JobLoad {
	running: number;
	waiting: number;
}

/** Whether the Mac accepts new work: `running + waiting` is below the limit. */
export function acceptsWork(
	load: JobLoad,
	settings: CapacitySettings,
): boolean {
	const limit =
		settings.whenFull === "queue"
			? settings.maxTotalJobs
			: settings.maxParallelJobs;
	return load.running + load.waiting < limit;
}

/** Whether another job container may start now. */
export function hasFreeSlot(
	running: number,
	settings: CapacitySettings,
): boolean {
	return running < settings.maxParallelJobs;
}
