import * as z from "zod";
import { describeIssues } from "./issues.ts";
import { repoNameSchema, repoSchema } from "./repos.ts";
import { settingsChangeSchema, settingsSchema } from "./settings.ts";

// The messages the window (over IPC) and the CLI (over the local socket)
// exchange with core, defined once (see "Backyard app → Structure" in
// docs/app.md). Each schema reads what core answers: in memory and over
// IPC a date is a `Date`, in JSON the text `JSON.stringify` makes of it.

/** A date, as a `Date` or as the ISO 8601 text JSON makes of one. */
const dateSchema = z.union([
	z.date(),
	z.iso.datetime().transform((text) => new Date(text)),
]);

/** A gate's state, as its last event said; `offline` before any event. */
export const gateStateSchema = z.enum([
	/** Its runner program started and is connecting to GitHub. */
	"starting",
	/** It listens for jobs: GitHub shows it online. */
	"online",
	/** The app stopped it: GitHub shows it offline. */
	"offline",
	/** It ended without the app asking it to: GitHub shows it offline. */
	"error",
]);

/** A change of a gate's state, as the gates report it. */
export const gateEventSchema = z.object({
	repo: repoNameSchema,
	state: gateStateSchema,
	/**
	 * For `error`, what happened, such as the runner's exit code; for a
	 * `starting` after a retryable error, that error.
	 */
	message: z.string().optional(),
});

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
	/** The images jobs start from, each with its tag. */
	images: z.object({ job: z.string(), dind: z.string() }),
	/** The jobs the Mac holds, as the capacity rule counts them. */
	load: z.object({ running: z.int(), waiting: z.int() }),
	settings: settingsSchema,
	/** macOS opens Backyard when I log in. */
	startAtLogin: z.boolean(),
	repos: z.array(repoSchema.extend({ gate: gateStateSchema })),
	/**
	 * A runner release newer than the gates' runner, and by when the gates
	 * must run it; `null` while they run the newest, or before core could ask
	 * GitHub.
	 */
	runnerUpdate: z
		.object({ pinned: z.string(), latest: z.string(), deadline: dateSchema })
		.nullable()
		.default(null),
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

/** A step of a running job, as GitHub shows it. */
const jobStepSchema = z.object({
	/** Its place in the job, from 1. */
	number: z.int(),
	name: z.string(),
	/** Such as `queued`, `in_progress` or `completed`. */
	status: z.string(),
	/** Such as `success`, `failure` or `skipped`; `null` until it ends. */
	conclusion: z.string().nullable(),
	startedAt: dateSchema.nullable(),
	completedAt: dateSchema.nullable(),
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
			/** The job's steps as the latest poll showed them; none before. */
			steps: z.array(jobStepSchema).default([]),
		}),
	),
	/** The trusted jobs waiting in GitHub's queue for the Mac, oldest first. */
	waiting: z.array(jobSchema),
});

export type JobList = z.infer<typeof jobListSchema>;

/**
 * A job container's name, which also names the job's log file: a plain
 * file name.
 */
const containerNameSchema = z
	.string()
	.max(200)
	.regex(/^[\w.-]+$/, { error: "Must be a container's name" })
	.refine((name) => !/^\.+$/.test(name), {
		error: "Must be a container's name",
	});

/** What `job-log` answers. */
const jobLogSchema = z.object({
	/** The whole lines from the byte asked for on, without their line ends. */
	lines: z.array(z.string()),
	/** The byte after the last line, where the next `job-log` starts. */
	next: z.int().nonnegative(),
});

/** Where a finished job ran. */
export const jobPlaceSchema = z.enum(["mac", "github"]);

/**
 * Why a job ran on GitHub instead of the Mac: the Mac was full, it took no
 * work for another reason (paused, Docker gone, its gate not online), the
 * run was untrusted, or the job was drained on quit.
 */
export const githubReasonSchema = z.enum([
	"mac-full",
	"mac-offline",
	"fork-pr",
	"drained",
]);

/** How a finished job ended. */
export const jobResultSchema = z.enum(["passed", "failed", "cancelled"]);

/**
 * A finished job, as the history holds it, with what GitHub does not know
 * about it: where it ran, why it went to GitHub, and how long it waited for
 * the Mac.
 */
export const historyEntrySchema = z.object({
	id: z.int(),
	repo: repoNameSchema,
	workflow: z.string(),
	job: z.string(),
	/** The branch the run is for. */
	branch: z.string(),
	/** GitHub's job id. */
	jobId: z.int(),
	runUrl: z.string(),
	place: jobPlaceSchema,
	/** Why it ran on GitHub, for a job that did. */
	githubReason: githubReasonSchema.optional(),
	result: jobResultSchema,
	finishedAt: dateSchema,
	/** From when GitHub queued the job to when it started. */
	waitedMs: z.number(),
	durationMs: z.number(),
	/** The job's log file; none when it ran on GitHub or its log was deleted. */
	logPath: z.string().optional(),
	/**
	 * How many pages of the job's log the copy ignored, beyond its cap of
	 * pages a job may open (see "Security" in docs/security.md). Only set
	 * when it ignored any.
	 */
	skippedLogPages: z.int().optional(),
});

/** What `list-history` answers: a page of the finished jobs that match, newest first. */
const historyPageSchema = z.object({
	entries: z.array(historyEntrySchema),
	/** How many finished jobs match, on every page. */
	total: z.int().nonnegative(),
	/**
	 * Every repo the history holds jobs of, whatever the filters, for the
	 * History screen's repo filter.
	 */
	repos: z.array(repoNameSchema),
});

/** An event of core, as `subscribe` sends them. */
const eventSchema = z.discriminatedUnion("type", [
	/** A gate's state changed. */
	z.object({ type: z.literal("gate"), ...gateEventSchema.shape }),
	/**
	 * A stored file could not be read, because it is broken or in an old
	 * format: core runs with the defaults, and the file was moved to `backup`.
	 */
	z.object({ type: z.literal("unreadable-file"), backup: z.string() }),
	/**
	 * Docker became ready for jobs, or not: it stopped answering, or the job
	 * images could not be got.
	 */
	z.object({ type: z.literal("docker"), ready: z.boolean() }),
	/** A job container started, with a one-time runner of `repo`. */
	z.object({
		type: z.literal("container-started"),
		name: z.string(),
		repo: repoNameSchema,
	}),
	/** A job ended and its history row was written. */
	z.object({ type: z.literal("job-finished"), entry: historyEntrySchema }),
	/** Something went wrong; the message says what, never with a token. */
	z.object({ type: z.literal("error"), message: z.string() }),
]);

/** A line of the stream that follows `subscribe`'s answer. */
export const eventLineSchema = z.object({ event: eventSchema });

export type EventLine = z.input<typeof eventLineSchema>;

/** An event of core, as a client reads it with `eventLineSchema`: dates as `Date`. */
export type ReadEvent = z.output<typeof eventSchema>;

/**
 * A GitHub token, as `set-token` carries it: one word of printable
 * characters. Core keeps it and never answers it.
 */
const tokenSchema = z
	.string()
	.min(1)
	.max(1000)
	.regex(/^[\x21-\x7e]+$/, { error: "Must be printable, without spaces" });

/**
 * The app's token is fine-grained (see "Token setup" in
 * docs/github-access.md): a classic one reaches every repo I can, not only
 * those my account owns. An organization's fine-grained token starts the
 * same way, so this keeps out only the classic kinds.
 */
function isFineGrainedWhenApp(request: { name: string; token: string }) {
	return request.name !== "app" || request.token.startsWith("github_pat_");
}

/**
 * Every message the window and the CLI may send. A field a message does not
 * have is refused, so a misspelt one does not pass unseen.
 */
const requestSchemas = {
	/** Answers `statusSchema`. */
	status: z.strictObject({ type: z.literal("status") }),
	/** Answers `jobListSchema`. */
	"list-jobs": z.strictObject({ type: z.literal("list-jobs") }),
	/**
	 * Reads the log of the job a container runs or ran, as Backyard copies
	 * it, from byte `from` on. Answers `jobLogSchema`.
	 */
	"job-log": z.strictObject({
		type: z.literal("job-log"),
		container: containerNameSchema,
		/** The byte to start at: 0, or the `next` of the last answer. */
		from: z.int().nonnegative().default(0),
	}),
	/**
	 * A page of the finished jobs, newest first: those of `repo`, with
	 * `result`, run in `place` and with the log of `container`; a filter not
	 * given matches every job.
	 * With `after`, only the jobs after that one; skips the `offset` newest
	 * of them and answers at most `limit`. Answers `historyPageSchema`.
	 */
	"list-history": z.strictObject({
		type: z.literal("list-history"),
		repo: repoNameSchema.optional(),
		result: jobResultSchema.optional(),
		place: jobPlaceSchema.optional(),
		/** The job container whose log is the job's, for the job detail. */
		container: containerNameSchema.optional(),
		limit: z.int().min(1).max(200).default(50),
		offset: z.int().nonnegative().default(0),
		/**
		 * The last job of the page before: the page starts after it, so a job
		 * that finished in between does not move a job onto two pages.
		 */
		after: z.object({ finishedAt: dateSchema, id: z.int() }).optional(),
	}),
	/**
	 * Adds a repo: sets its `RUNNER_STATUS_TOKEN` secret, registers its gate
	 * and keeps it in the repo list. Answers the repo.
	 */
	"add-repo": z.strictObject({
		type: z.literal("add-repo"),
		repo: repoNameSchema,
		/** Its jobs get their own Docker; off when not given. */
		dockerAccess: z.boolean().default(false),
	}),
	/** Removes a repo, its gate and its registration. Answers `null`. */
	"remove-repo": z.strictObject({
		type: z.literal("remove-repo"),
		repo: repoNameSchema,
	}),
	/** Pauses one repo, or Backyard as a whole without `repo`. Answers `null`. */
	pause: z.strictObject({
		type: z.literal("pause"),
		repo: repoNameSchema.optional(),
	}),
	/** Resumes one repo, or Backyard as a whole without `repo`. Answers `null`. */
	resume: z.strictObject({
		type: z.literal("resume"),
		repo: repoNameSchema.optional(),
	}),
	/**
	 * Turns Docker access of a repo Backyard serves on or off, for its jobs
	 * that start from then on. Answers `null`.
	 */
	"set-docker-access": z.strictObject({
		type: z.literal("set-docker-access"),
		repo: repoNameSchema,
		dockerAccess: z.boolean(),
	}),
	/**
	 * Cancels a workflow run of a repo Backyard serves, every job of it,
	 * as GitHub cancels only whole runs. Answers `null`.
	 */
	"cancel-run": z.strictObject({
		type: z.literal("cancel-run"),
		repo: repoNameSchema,
		/** GitHub's run id, as `list-jobs` names it with each job. */
		runId: z.int().positive(),
	}),
	/**
	 * Clears the cache volume of a repo Backyard serves, refused while a job
	 * of the repo runs. Answers `null`.
	 */
	"clear-cache": z.strictObject({
		type: z.literal("clear-cache"),
		repo: repoNameSchema,
	}),
	/** Changes some settings, keeps the others. Answers every setting. */
	"set-settings": z.strictObject({
		type: z.literal("set-settings"),
		settings: settingsChangeSchema,
	}),
	/** Has macOS open Backyard when I log in, or not. Answers `null`. */
	"set-start-at-login": z.strictObject({
		type: z.literal("set-start-at-login"),
		startAtLogin: z.boolean(),
	}),
	/**
	 * Keeps the app's GitHub token or the `RUNNER_STATUS_TOKEN` value; a new
	 * `RUNNER_STATUS_TOKEN` goes into every repo at once. Answers the repos
	 * where that failed, never a token.
	 */
	"set-token": z
		.strictObject({
			type: z.literal("set-token"),
			name: z.enum(["app", "runnerStatus"]),
			token: tokenSchema,
		})
		.refine(isFineGrainedWhenApp, {
			path: ["token"],
			error: "Must be a fine-grained token, which starts with github_pat_",
		}),
	/**
	 * Asks the app to quit, the way its Quit menu item does: it drains first
	 * when drain on quit is on. Answers `null` at once, before the app stops.
	 */
	quit: z.strictObject({ type: z.literal("quit") }),
	/**
	 * Answers `null`, then every event of core as it comes, one
	 * `eventLineSchema` each, until the connection closes.
	 */
	subscribe: z.strictObject({ type: z.literal("subscribe") }),
};

export type RequestType = keyof typeof requestSchemas;

export type ControlRequest = z.infer<(typeof requestSchemas)[RequestType]>;

/** The messages that get one answer, unlike `subscribe`. */
export type CallRequest = Exclude<ControlRequest, { type: "subscribe" }>;

/** What each message answers when it succeeds. */
const resultSchemas = {
	status: statusSchema,
	"list-jobs": jobListSchema,
	"job-log": jobLogSchema,
	"list-history": historyPageSchema,
	"add-repo": repoSchema,
	"remove-repo": z.null(),
	pause: z.null(),
	resume: z.null(),
	"set-docker-access": z.null(),
	"cancel-run": z.null(),
	"clear-cache": z.null(),
	"set-settings": settingsSchema,
	"set-start-at-login": z.null(),
	"set-token": z.object({
		/** The repos whose `RUNNER_STATUS_TOKEN` could not be set, and why. */
		failedRepos: z.array(
			z.object({ repo: repoNameSchema, message: z.string() }),
		),
	}),
	quit: z.null(),
	subscribe: z.null(),
} satisfies Record<RequestType, z.ZodType>;

/** What a message of type `Type` answers when it succeeds, as core gives it. */
export type Result<Type extends RequestType> = z.input<
	(typeof resultSchemas)[Type]
>;

/** Why core refused a change. */
const coreErrorCodeSchema = z.enum([
	/** Core is still starting, could not start, or is stopping. */
	"not-running",
	/** The repo is not one Backyard serves. */
	"unknown-repo",
	/** The repo is one Backyard serves already. */
	"repo-exists",
	/** Adding a repo needs the `RUNNER_STATUS_TOKEN` value, which is not set. */
	"no-runner-status-token",
	/** The settings would not fit together, or one is out of range. */
	"invalid-settings",
	/** A job of the repo runs, so its cache cannot be cleared. */
	"cache-in-use",
]);

export type CoreErrorCode = z.infer<typeof coreErrorCodeSchema>;

/** Why a message got an error answer. */
const errorCodeSchema = z.enum([
	/** The line is not JSON. */
	"bad-json",
	/** The message is longer than `MAX_MESSAGE_BYTES`. */
	"too-large",
	/** The message has no `type`, or one that is not in `requestSchemas`. */
	"unknown-message",
	/** The message's fields do not fit its type. */
	"invalid-message",
	/** No whole message came within the time limit. */
	"timeout",
	...coreErrorCodeSchema.options,
	/** GitHub, Docker, a gate or a file refused; the message says which. */
	"failed",
]);

export type ErrorCode = z.infer<typeof errorCodeSchema>;

const errorAnswerSchema = z.object({
	ok: z.literal(false),
	error: z.object({ code: errorCodeSchema, message: z.string() }),
});

export type ErrorAnswer = z.infer<typeof errorAnswerSchema>;

/** What a message of type `type` answers: its result, or an error. */
export function answerSchema<Type extends RequestType>(type: Type) {
	return z.union([
		z.object({ ok: z.literal(true), result: resultSchemas[type] }),
		errorAnswerSchema,
	]);
}

/**
 * What a message of type `Type` answers when it succeeds, as a client reads
 * it with `answerSchema`: dates as `Date`.
 */
export type ReadResult<Type extends RequestType> = z.output<
	(typeof resultSchemas)[Type]
>;

/** The answer to a message of type `Type`, as a client reads it. */
export type ReadAnswer<Type extends RequestType> =
	| { ok: true; result: ReadResult<Type> }
	| ErrorAnswer;

/** The answer core gives to a message of type `Type`. */
export type Answer<Type extends RequestType = RequestType> =
	| { ok: true; result: Result<Type> }
	| ErrorAnswer;

/** The longest message the socket reads, in bytes. */
export const MAX_MESSAGE_BYTES = 64 * 1024;

/** An error answer. */
export function errorAnswer(code: ErrorCode, message: string): ErrorAnswer {
	return { ok: false, error: { code, message } };
}

/**
 * The message `input` holds, or the error answer that says what is wrong
 * with it. The answer repeats no value of the message, so a token sent in
 * a broken message does not come back.
 */
export function parseRequest(
	input: unknown,
): { ok: true; request: ControlRequest } | ErrorAnswer {
	const type =
		typeof input === "object" && input !== null && "type" in input
			? input.type
			: undefined;
	if (typeof type !== "string" || !Object.hasOwn(requestSchemas, type)) {
		return errorAnswer(
			"unknown-message",
			`Unknown message type. Known: ${Object.keys(requestSchemas).join(", ")}`,
		);
	}
	const parsed = requestSchemas[type as RequestType].safeParse(input);
	if (!parsed.success) {
		return errorAnswer("invalid-message", describeIssues(parsed.error));
	}
	return { ok: true, request: parsed.data };
}
