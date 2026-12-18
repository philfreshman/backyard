import type { Clock } from "../adapters/clock/clock.ts";
import type {
	GitHub,
	JobDetails,
	RepoPoll,
} from "../adapters/github/github.ts";
import type { NewHistoryEntry } from "../adapters/storage/history.ts";
import { macEntry, type SeenJob } from "./job-record.ts";
import type { EndedCopy, JobRunner } from "./job-runner.ts";

/** What `MacJobs` needs of a runner; the loop's `JobRunner` is one. */
export type MacRunner = Pick<
	JobRunner,
	"name" | "repo" | "startedAt" | "jobId" | "stopRequested"
>;

/** What `MacJobs` works with. */
interface MacJobsContext {
	github: GitHub;
	clock: Clock;
	/** The app's runners, from their registration until their container is gone. */
	runners: () => Iterable<MacRunner>;
	/** The app is stopping: GitHub is asked about a job once, not again. */
	stopping: () => boolean;
	/** Writes a history row. */
	record: (entry: NewHistoryEntry) => void;
	reportError: (message: string) => void;
}

/** How long a job seen in no poll is still remembered. */
const FORGET_MS = 60 * 60 * 1000;
/** Jobs asked about for a runner that no poll showed with a job. */
const MAX_CANDIDATES = 10;
/** Tries, 2 s apart, to see a job completed after its container ended. */
const DETAIL_TRIES = 5;
const DETAIL_RETRY_MS = 2_000;

/**
 * The jobs that wait for the Mac or run on it, from the polls of the job
 * loop: it remembers when each was first seen, tells which job each of the
 * app's runners took, and writes the history row of a runner's job once its
 * container is gone (see "The job loop" in docs/job-flow.md).
 */
export class MacJobs {
	readonly #context: MacJobsContext;
	/** The jobs the polls showed, by job id. */
	readonly #seen = new Map<number, SeenJob>();

	constructor(context: MacJobsContext) {
		this.#context = context;
	}

	/** The job with `id` as the latest poll that showed it, if one did. */
	seen(id: number): SeenJob | undefined {
		return this.#seen.get(id);
	}

	/**
	 * Remembers when each job of the fresh `polls`, made at `now`, was first
	 * seen, and forgets the jobs no poll showed for an hour, unless a runner
	 * took them.
	 */
	noteSeen(polls: Iterable<RepoPoll>, now: Date): void {
		for (const { queued, running } of polls) {
			for (const job of [...queued, ...running]) {
				const seen = this.#seen.get(job.id);
				if (seen) Object.assign(seen, { job, lastSeen: now });
				else this.#seen.set(job.id, { job, firstSeen: now, lastSeen: now });
			}
		}
		this.#forgetOld(now);
	}

	#forgetOld(now: Date): void {
		const jobsOfRunners = new Set(
			[...this.#context.runners()].map((runner) => runner.jobId),
		);
		for (const [id, seen] of this.#seen) {
			const age = now.getTime() - seen.lastSeen.getTime();
			if (age > FORGET_MS && !jobsOfRunners.has(id)) this.#seen.delete(id);
		}
	}

	/** Notes which job each runner took, by the runner name GitHub shows. */
	noteTaken(polls: Iterable<RepoPoll>): void {
		const runners = new Map(
			[...this.#context.runners()].map((runner) => [runner.name, runner]),
		);
		for (const { running } of polls) {
			for (const job of running) {
				const runner = job.runnerName && runners.get(job.runnerName);
				if (runner) runner.jobId = job.id;
			}
		}
	}

	/**
	 * Writes the history row of the job the runner ran, once its container
	 * is gone, and answers whether it did. A runner whose job GitHub did not
	 * describe is reported; one that ran no job is not.
	 */
	async recordEnded(
		runner: MacRunner,
		copy: EndedCopy | undefined,
	): Promise<boolean> {
		const job = await this.#findJob(runner);
		if (job) {
			this.#context.record(
				macEntry({
					...job,
					stopped: runner.stopRequested,
					copy,
					now: this.#context.clock.now(),
				}),
			);
			return true;
		}
		if (runner.jobId !== undefined) {
			this.#context.reportError(
				`The result of job ${runner.jobId} of ${runner.repo}, which ${runner.name} ran, could not be read from GitHub; the job has no history row`,
			);
		}
		return false;
	}

	/**
	 * The job the runner ran, with GitHub's details: the one a poll showed
	 * with the runner, or else the one of the jobs of its repo seen since it
	 * started that GitHub says the runner took.
	 */
	async #findJob(
		runner: MacRunner,
	): Promise<{ seen: SeenJob; details: JobDetails } | undefined> {
		const candidates =
			runner.jobId === undefined
				? this.#candidates(runner)
				: [this.#seen.get(runner.jobId)].filter((seen) => seen !== undefined);
		for (const seen of candidates) {
			const details = await this.#detailsIfRanBy(runner, seen.job.id);
			if (details) return { seen, details };
		}
		return undefined;
	}

	/**
	 * The jobs of the runner's repo seen since it started that no other
	 * runner took, the latest seen first.
	 */
	#candidates(runner: MacRunner): SeenJob[] {
		const taken = new Set(
			[...this.#context.runners()].map((other) => other.jobId),
		);
		return [...this.#seen.values()]
			.filter(
				(seen) =>
					seen.job.repo === runner.repo &&
					seen.lastSeen >= runner.startedAt &&
					!taken.has(seen.job.id),
			)
			.toSorted((a, b) => b.lastSeen.getTime() - a.lastSeen.getTime())
			.slice(0, MAX_CANDIDATES);
	}

	/**
	 * GitHub's details of a job, if the runner ran it. Right after the
	 * container ended, GitHub may not show the job completed yet, so it asks
	 * again a few times; after that the details are as they are.
	 */
	async #detailsIfRanBy(
		runner: MacRunner,
		jobId: number,
	): Promise<JobDetails | undefined> {
		const { github, clock, stopping } = this.#context;
		for (let tries = 1; ; tries++) {
			const details = await github
				.getJob(runner.repo, jobId)
				.catch(() => undefined);
			if (details && details.runnerName !== runner.name) return undefined;
			const last = tries >= DETAIL_TRIES || stopping();
			if (last || details?.status === "completed") return details;
			await clock.sleep(DETAIL_RETRY_MS);
		}
	}
}
