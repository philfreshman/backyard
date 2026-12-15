import type {
	BackyardJob,
	JobDetails,
	RunningJob,
} from "../adapters/github/github.ts";
import type {
	GitHubReason,
	JobResult,
	NewHistoryEntry,
} from "../adapters/storage/history.ts";
import type { EndedCopy } from "./job-runner.ts";

/** A job the app has seen in a poll, queued or running. */
export interface SeenJob {
	/** As the latest poll showed it: running, with its runner and steps, once a runner took it. */
	job: BackyardJob | RunningJob;
	/** When a poll first showed it; its wait for the Mac counts from here. */
	firstSeen: Date;
	lastSeen: Date;
}

/** What the history needs of a job that ran on the Mac. */
export interface MacJob {
	seen: SeenJob;
	details: JobDetails;
	/** The app stopped the container. */
	stopped: boolean;
	copy: EndedCopy | undefined;
	now: Date;
}

/**
 * The history row of a job that ran on the Mac. Its wait counts from when
 * the app first saw it queued, not from GitHub's `created_at`, which for a
 * job that needs another one is the start of the run (see docs/spikes.md).
 */
export function macEntry({
	seen,
	details,
	stopped,
	copy,
	now,
}: MacJob): NewHistoryEntry {
	const startedAt = details.startedAt ?? seen.firstSeen;
	const finishedAt = details.completedAt ?? now;
	return {
		...jobFields(seen.job),
		place: "mac",
		result: resultOf(details.conclusion, stopped),
		finishedAt,
		waitedMs: span(seen.firstSeen, startedAt),
		durationMs: span(startedAt, finishedAt),
		...(copy && {
			logPath: copy.logPath,
			skippedLogPages: copy.result.skippedPages,
		}),
	};
}

/** How a job ended, as GitHub tells it. */
type Ending = Pick<JobDetails, "conclusion" | "startedAt" | "completedAt">;

/**
 * The history row of a job that ran on GitHub for `reason`, which the app
 * saw first at `firstSeen`.
 */
export function githubEntry(
	seen: { job: BackyardJob; firstSeen: Date },
	ending: Ending,
	reason: GitHubReason,
	now: Date,
): NewHistoryEntry {
	const startedAt = ending.startedAt ?? seen.firstSeen;
	const finishedAt = ending.completedAt ?? now;
	return {
		...jobFields(seen.job),
		place: "github",
		githubReason: reason,
		result: resultOf(ending.conclusion, false),
		finishedAt,
		waitedMs: span(seen.firstSeen, startedAt),
		durationMs: span(startedAt, finishedAt),
	};
}

/** The history row of a job whose run the app cancelled as untrusted. */
export function forkEntry(seen: SeenJob, now: Date): NewHistoryEntry {
	return cancelledEntry(seen, "fork-pr", now);
}

/**
 * The history row of a job that waited for the Mac when the app quit, and
 * whose run the app cancelled to re-run it on GitHub.
 */
export function drainedEntry(seen: SeenJob, now: Date): NewHistoryEntry {
	return cancelledEntry(seen, "drained", now);
}

/** The history row of a queued job whose run the app cancelled, for `reason`. */
function cancelledEntry(
	seen: SeenJob,
	reason: GitHubReason,
	now: Date,
): NewHistoryEntry {
	return {
		...jobFields(seen.job),
		place: "github",
		githubReason: reason,
		result: "cancelled",
		finishedAt: now,
		waitedMs: span(seen.firstSeen, now),
		durationMs: 0,
	};
}

function jobFields(job: BackyardJob) {
	return {
		repo: job.repo,
		workflow: job.workflowName ?? "",
		job: job.name,
		branch: job.headBranch ?? "",
		jobId: job.id,
		runUrl: job.runUrl,
	};
}

/**
 * GitHub's conclusion as a result. A job without one has not been completed
 * yet, as after its container was stopped or Docker went away.
 */
function resultOf(conclusion: string | null, stopped: boolean): JobResult {
	if (conclusion === "success") return "passed";
	if (conclusion === "cancelled") return "cancelled";
	if (conclusion === null && stopped) return "cancelled";
	return "failed";
}

function span(from: Date, to: Date): number {
	return Math.max(0, to.getTime() - from.getTime());
}
