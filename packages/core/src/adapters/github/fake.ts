import type { RunnerRelease } from "../../rules/runner-update.ts";
import {
	type GitHub,
	GitHubError,
	type JitRunner,
	type JobDetails,
	type JobStep,
	type BackyardJob,
	type OtherJob,
	type RateLimit,
	type RepoName,
	type RepoPoll,
	type RunningJob,
	type RunnerToken,
	type RunResult,
} from "./github.ts";

/** A call the fake received. */
export interface FakeCall {
	method: keyof GitHub;
	args: unknown[];
}

/** How long the fake's gate tokens last, like GitHub's: an hour. */
const TOKEN_LIFETIME_MS = 60 * 60 * 1000;

/**
 * GitHub in memory, for tests of the code that uses the GitHub adapter. A test
 * queues jobs, lets a runner take and finish them, and sets runs, then checks
 * what the code under test did through `calls`, `runners` and `secrets`.
 * `failNext` makes a method fail, for example with a rate limit.
 */
export class FakeGitHub implements GitHub {
	/** Every call, in order. */
	readonly calls: FakeCall[] = [];
	/** The one-time runners registered and not deleted, by runner id. */
	readonly runners = new Map<number, { repo: RepoName; name: string }>();
	/** The runs `getRun` answers, by run id. */
	readonly runs = new Map<number, RunResult>();
	/** The `RUNNER_STATUS_TOKEN` set in each repo. */
	readonly secrets = new Map<RepoName, string>();
	/** What `rateLimit` answers. */
	budget: RateLimit | undefined;
	/** What `runnerReleases` answers. */
	releases: RunnerRelease[] = [];

	#queued: BackyardJob[] = [];
	#running: RunningJob[] = [];
	/** Jobs on GitHub-hosted runners, listed while their run has not completed. */
	#others: OtherJob[] = [];
	/** What `getJob` answers, for every job queued so far. */
	readonly #details = new Map<number, JobDetails>();
	readonly #failures = new Map<keyof GitHub, GitHubError[]>();
	#lastId = 0;

	/**
	 * Puts a job in GitHub's queue, as if its workflow had just started. Its
	 * run is queued too, unless the run is known already.
	 */
	queueJob(job: BackyardJob): void {
		this.#queued.push(job);
		if (!this.runs.has(job.runId)) {
			this.#setRun(job.repo, job.runId, "queued", null);
		}
		this.#details.set(job.id, {
			id: job.id,
			status: "queued",
			conclusion: null,
			runnerName: null,
			startedAt: null,
			completedAt: null,
		});
	}

	/**
	 * A runner takes a queued job, as GitHub hands it to the first runner of
	 * the repo with matching labels. Its run is in progress.
	 */
	startJob(jobId: number, runnerName: string, at = new Date()): void {
		const job = this.#queued.find((each) => each.id === jobId);
		if (!job) throw new Error(`Job ${jobId} is not queued`);
		this.#queued = this.#queued.filter((each) => each !== job);
		this.#running.push({ ...job, runnerName, steps: [] });
		this.#setRun(job.repo, job.runId, "in_progress", null);
		this.#update(jobId, { status: "in_progress", runnerName, startedAt: at });
	}

	/**
	 * A job starts on a GitHub-hosted runner, as when `pick-runner` sent it
	 * there. Its run is in progress.
	 */
	startHostedJob(job: BackyardJob, at = new Date()): void {
		this.#others.push({
			...job,
			status: "in_progress",
			conclusion: null,
			startedAt: at,
			completedAt: null,
		});
		this.#setRun(job.repo, job.runId, "in_progress", null);
		this.#details.set(job.id, {
			id: job.id,
			status: "in_progress",
			conclusion: null,
			runnerName: "GitHub Actions 1",
			startedAt: at,
			completedAt: null,
		});
	}

	/** A running job's steps, as the next poll shows them. */
	setSteps(jobId: number, steps: JobStep[]): void {
		this.#running = this.#running.map((job) =>
			job.id === jobId ? { ...job, steps } : job,
		);
	}

	/**
	 * A running job ends, on a Backyard runner or a GitHub-hosted one. When it
	 * was the last job of its run, the run is completed with the job's
	 * conclusion. GitHub deletes the registration of the one-time runner that
	 * ran it.
	 */
	finishJob(jobId: number, conclusion: string, at = new Date()): void {
		const job = this.#finish(jobId, conclusion, at);
		const left = [
			...this.#queued,
			...this.#running,
			...this.#others.filter(({ status }) => status !== "completed"),
		];
		if (!left.some((each) => each.runId === job.runId)) {
			this.#setRun(job.repo, job.runId, "completed", conclusion);
		}
	}

	/** Ends a running job, and answers it. */
	#finish(jobId: number, conclusion: string, at: Date): BackyardJob {
		this.#update(jobId, { status: "completed", conclusion, completedAt: at });
		const hosted = this.#others.find(
			(each) => each.id === jobId && each.status !== "completed",
		);
		if (hosted) {
			const ended = {
				...hosted,
				status: "completed",
				conclusion,
				completedAt: at,
			};
			this.#others = this.#others.map((each) =>
				each === hosted ? ended : each,
			);
			return ended;
		}
		const job = this.#running.find((each) => each.id === jobId);
		if (!job) throw new Error(`Job ${jobId} is not running`);
		this.#running = this.#running.filter((each) => each !== job);
		for (const [id, runner] of this.runners) {
			if (runner.name === job.runnerName) this.runners.delete(id);
		}
		return job;
	}

	/** Makes the next call of `method` throw `error`. */
	failNext(method: keyof GitHub, error: GitHubError): void {
		this.#failures.set(method, [...(this.#failures.get(method) ?? []), error]);
	}

	async poll(repo: RepoName): Promise<RepoPoll> {
		this.#receive("poll", repo);
		return {
			queued: this.#queued.filter((job) => job.repo === repo),
			running: this.#running.filter((job) => job.repo === repo),
			others: this.#others.filter(
				(job) =>
					job.repo === repo && this.runs.get(job.runId)?.status !== "completed",
			),
		};
	}

	async createJitRunner(
		repo: RepoName,
		runnerName: string,
	): Promise<JitRunner> {
		this.#receive("createJitRunner", repo, runnerName);
		const runnerId = this.#nextId();
		this.runners.set(runnerId, { repo, name: runnerName });
		return { runnerId, encodedJitConfig: `jit-config-${runnerId}` };
	}

	async createRegistrationToken(repo: RepoName): Promise<RunnerToken> {
		this.#receive("createRegistrationToken", repo);
		return this.#token("registration");
	}

	async createRemoveToken(repo: RepoName): Promise<RunnerToken> {
		this.#receive("createRemoveToken", repo);
		return this.#token("remove");
	}

	async deleteRunner(repo: RepoName, runnerId: number): Promise<void> {
		this.#receive("deleteRunner", repo, runnerId);
		if (!this.runners.delete(runnerId)) throw notFound();
	}

	async cancelRun(repo: RepoName, runId: number): Promise<void> {
		this.#receive("cancelRun", repo, runId);
		for (const job of [...this.#queued, ...this.#running]) {
			if (job.runId !== runId) continue;
			this.#update(job.id, {
				status: "completed",
				conclusion: "cancelled",
				completedAt: new Date(),
			});
		}
		this.#queued = this.#queued.filter((job) => job.runId !== runId);
		this.#running = this.#running.filter((job) => job.runId !== runId);
		this.#setRun(repo, runId, "completed", "cancelled");
	}

	/** Like GitHub, re-runs only a run that has completed, such as one cancelled. */
	async rerunRun(repo: RepoName, runId: number): Promise<void> {
		this.#receive("rerunRun", repo, runId);
		const run = this.runs.get(runId);
		if (run && run.status !== "completed") {
			throw new GitHubError("The run has not completed yet", 403);
		}
		this.#setRun(repo, runId, "queued", null);
	}

	async runnerReleases(): Promise<RunnerRelease[]> {
		this.#receive("runnerReleases");
		return this.releases;
	}

	async getRun(repo: RepoName, runId: number): Promise<RunResult> {
		this.#receive("getRun", repo, runId);
		const run = this.runs.get(runId);
		if (!run) throw notFound();
		return run;
	}

	async getJob(repo: RepoName, jobId: number): Promise<JobDetails> {
		this.#receive("getJob", repo, jobId);
		const details = this.#details.get(jobId);
		if (!details) throw notFound();
		return { ...details };
	}

	async setRunnerStatusToken(repo: RepoName, value: string): Promise<void> {
		this.#receive("setRunnerStatusToken", repo, value);
		this.secrets.set(repo, value);
	}

	forget(repo: RepoName): void {
		this.#receive("forget", repo);
	}

	rateLimit(): RateLimit | undefined {
		return this.budget;
	}

	/** Records a call, and throws the failure set for it, if any. */
	#receive(method: keyof GitHub, ...args: unknown[]): void {
		this.calls.push({ method, args });
		const failure = this.#failures.get(method)?.shift();
		if (failure) throw failure;
	}

	#update(jobId: number, change: Partial<JobDetails>): void {
		const details = this.#details.get(jobId);
		if (details) this.#details.set(jobId, { ...details, ...change });
	}

	#nextId(): number {
		this.#lastId += 1;
		return this.#lastId;
	}

	#token(kind: string): RunnerToken {
		return {
			token: `${kind}-token-${this.#nextId()}`,
			expiresAt: new Date(Date.now() + TOKEN_LIFETIME_MS),
		};
	}

	#setRun(
		repo: RepoName,
		id: number,
		status: string,
		conclusion: string | null,
	): void {
		const url = `https://github.com/${repo}/actions/runs/${id}`;
		this.runs.set(id, { id, status, conclusion, url });
	}
}

function notFound(): GitHubError {
	return new GitHubError("Not Found", 404);
}
