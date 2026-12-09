import * as z from "zod";
import { repoNameSchema, repoSchema } from "./repos.ts";
import { settingsSchema } from "./settings.ts";

// The messages the window (over IPC) and the CLI (over the local socket)
// exchange with core, defined once (see "Backyard app → Structure" in
// docs/overview.md). Each schema reads what core answers: in memory and over
// IPC a date is a `Date`, in JSON the text `JSON.stringify` makes of it.

/** A date, as a `Date` or as the ISO 8601 text JSON makes of one. */
const dateSchema = z.union([
	z.date(),
	z.iso.datetime().transform((text) => new Date(text)),
]);

/** A gate's state, as its last event said; `offline` before any event. */
const gateStateSchema = z.enum(["starting", "online", "offline", "error"]);

/** What `status` answers. */
export const statusSchema = z.object({
	/** Where core is: it runs the job loop only while `running`. */
	state: z.enum(["starting", "running", "failed", "stopping"]),
	/** Why core could not start, when `failed`. */
	error: z.string().optional(),
	/** I paused Backyard as a whole. */
	paused: z.boolean(),
	/** Docker answers and has the job images. */
	dockerReady: z.boolean(),
	/** The jobs the Mac holds, as the capacity rule counts them. */
	load: z.object({ running: z.int(), waiting: z.int() }),
	settings: settingsSchema,
	repos: z.array(repoSchema.extend({ gate: gateStateSchema })),
});

export type Status = z.infer<typeof statusSchema>;

/** A job of a repo Backyard serves, as GitHub lists it. */
const jobSchema = z.object({
	/** GitHub's job id. */
	id: z.int(),
	repo: repoNameSchema,
	/** When GitHub queued the job. */
	queuedAt: dateSchema,
	name: z.string(),
	runId: z.int(),
	workflowName: z.string().nullable(),
	headBranch: z.string().nullable(),
	/** The event that started the run, such as `push`. */
	event: z.string(),
	/** `owner/name` of the repo the run's code comes from. */
	headRepository: z.string().nullable(),
	runUrl: z.string(),
});

/** What `list-jobs` answers. */
export const jobListSchema = z.object({
	/**
	 * The job containers, a runner still starting or waiting for its job
	 * included, with the job each took once a poll showed it.
	 */
	running: z.array(
		z.object({
			container: z.string(),
			repo: repoNameSchema,
			/** When the poll was made that led to the runner's start. */
			since: dateSchema,
			job: jobSchema.optional(),
		}),
	),
	/** The trusted jobs waiting in GitHub's queue for the Mac, oldest first. */
	waiting: z.array(jobSchema),
});

export type JobList = z.infer<typeof jobListSchema>;
