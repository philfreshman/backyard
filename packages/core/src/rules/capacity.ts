import * as z from "zod";

/**
 * The capacity settings, with their defaults. See "Capacity settings" in
 * docs/overview.md.
 */
export const capacitySettingsSchema = z
	.object({
		/** At most this many job containers run at once. */
		maxParallelJobs: z.int().min(1).default(3),
		/**
		 * What happens when every slot is busy: `offline` sends new work to
		 * GitHub, `queue` lets it wait for the Mac up to `maxTotalJobs`.
		 */
		whenFull: z.enum(["offline", "queue"]).default("offline"),
		/** Running plus waiting jobs, in Queue mode only. */
		maxTotalJobs: z.int().min(1).default(6),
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
