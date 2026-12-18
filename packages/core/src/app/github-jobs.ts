import type { Clock } from "../adapters/clock/clock.ts";
import type { GitHub, OtherJob, RepoName } from "../adapters/github/github.ts";
import type {
	GitHubReason,
	History,
	NewHistoryEntry,
} from "../adapters/storage/history.ts";
import { messageOf } from "../rules/errors.ts";
import { isTrustedRun } from "../rules/trust.ts";
import type { GateDown } from "./gate-sync.ts";
import { githubEntry } from "./job-record.ts";

/** What `GitHubJobs` works with. */
interface GitHubJobsContext {
	github: GitHub;
	history: History;
	clock: Clock;
	/** Writes a history row. */
	record: (entry: NewHistoryEntry) => void;
	reportError: (message: string) => void;
}

/** How long a job is remembered after a poll last showed it. */
const FORGET_MS = 60 * 60 * 1000;
/** Rounds in a row that ask GitHub how a job ended before the app gives up on it. */
const MAX_TRIES = 5;

/** A job on GitHub that the app follows until it ends. */
interface Followed {
	job: OtherJob;
	firstSeen: Date;
	lastSeen: Date;
	reason: GitHubReason;
	/**
	 * How often in a row GitHub was asked how the job ended, without an
	 * answer, since a poll last showed it.
	 */
	tries: number;
}

/**
 * The jobs `pick-runner` sent to GitHub because the Mac took no work, from
 * the runs the job loop polls anyway: it follows each of them from when a
 * poll first shows it until it ends, and then writes its history row (see
 * "The job loop" in docs/job-flow.md).
 */
export class GitHubJobs {
	readonly #context: GitHubJobsContext;
	readonly #followed = new Map<number, Followed>();
	/**
	 * The jobs the app decided not to record, with when a poll last showed
	 * each: it decides once, when it first sees a job.
	 */
	readonly #passedOver = new Map<number, Date>();

	constructor(context: GitHubJobsContext) {
		this.#context = context;
	}

	/**
	 * Notes the other jobs of each repo's fresh poll, given why its gate is
	 * not online, and records those that ended.
	 */
	async update(
		polls: ReadonlyMap<RepoName, readonly OtherJob[]>,
		whyDown: (repo: RepoName) => GateDown | undefined,
	): Promise<void> {
		const now = this.#context.clock.now();
		for (const [repo, jobs] of polls) {
			const down = whyDown(repo);
			for (const job of jobs) this.#note(job, down, now);
			await Promise.all(
				[...this.#followed.values()]
					.filter(({ job }) => job.repo === repo)
					.filter(({ job }) => !jobs.some(({ id }) => id === job.id))
					.map((followed) => this.#endedUnseen(followed)),
			);
		}
		this.#forgetOld(now);
	}

	#note(job: OtherJob, down: GateDown | undefined, now: Date): void {
		const followed = this.#followed.get(job.id);
		if (followed) {
			// Its run is back in the poll: the tries count again from 0.
			Object.assign(followed, { job, lastSeen: now, tries: 0 });
			if (job.status === "completed") this.#record(followed, job);
			return;
		}
		const passedOver =
			this.#passedOver.has(job.id) ||
			job.status === "completed" ||
			down === undefined ||
			!this.#sentForTheMac(job);
		if (passedOver) {
			this.#passedOver.set(job.id, now);
			return;
		}
		this.#followed.set(job.id, {
			job,
			firstSeen: now,
			lastSeen: now,
			reason: reasonFor(down),
			tries: 0,
		});
	}

	/**
	 * Forgets the jobs no poll showed for an hour, such as those of a repo
	 * no longer served.
	 */
	#forgetOld(now: Date): void {
		const old = (lastSeen: Date) =>
			now.getTime() - lastSeen.getTime() > FORGET_MS;
		for (const [id, lastSeen] of this.#passedOver) {
			if (old(lastSeen)) this.#passedOver.delete(id);
		}
		for (const [id, { lastSeen }] of this.#followed) {
			if (old(lastSeen)) this.#followed.delete(id);
		}
	}

	/**
	 * Whether the job went to GitHub only because the Mac took no work. An
	 * untrusted run goes there whatever the Mac does, and a drained run's
	 * jobs have their row already. GitHub does not tell whether a job's
	 * `runs-on` came from `pick-runner`, so only a job whose workflow and
	 * name ran on the Mac before counts: that leaves out the pick job and a
	 * job that always runs on GitHub.
	 */
	#sentForTheMac(job: OtherJob): boolean {
		const { history } = this.#context;
		return (
			isTrustedRun(job, job.repo) &&
			!history.wasDrained(job.runUrl) &&
			history.ranOnMac(job.repo, job.workflowName ?? "", job.name)
		);
	}

	/**
	 * A followed job whose run left the poll: GitHub says how it ended. When
	 * it does not, the next round asks again, up to `MAX_TRIES` rounds in a
	 * row; GitHub's lists of runs can leave a run out for a moment.
	 */
	async #endedUnseen(followed: Followed): Promise<void> {
		const { job } = followed;
		let why: string;
		try {
			const details = await this.#context.github.getJob(job.repo, job.id);
			if (details.status === "completed") {
				this.#record(followed, details);
				return;
			}
			why = `GitHub shows it ${details.status}`;
		} catch (error) {
			why = messageOf(error);
		}
		followed.tries += 1;
		if (followed.tries < MAX_TRIES) return;
		this.#followed.delete(job.id);
		this.#context.reportError(
			`How job ${job.id} of ${job.repo} ended on GitHub could not be read: ${why}; the job has no history row`,
		);
	}

	#record(followed: Followed, ending: Parameters<typeof githubEntry>[1]): void {
		this.#followed.delete(followed.job.id);
		this.#context.record(
			githubEntry(followed, ending, followed.reason, this.#context.clock.now()),
		);
	}
}

/** Why a job went to GitHub, from why its gate was not online. */
function reasonFor(down: GateDown): GitHubReason {
	return down === "full" ? "mac-full" : "mac-offline";
}
