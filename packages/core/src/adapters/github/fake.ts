import {
	type GitHub,
	GitHubError,
	type JitRunner,
	type BackyardJob,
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

	#queued: BackyardJob[] = [];
	#running: RunningJob[] = [];
	readonly #failures = new Map<keyof GitHub, GitHubError[]>();
	#lastId = 0;

	/** Puts a job in GitHub's queue, as if its workflow had just started. */
	queueJob(job: BackyardJob): void {
		this.#queued.push(job);
	}

	/**
	 * A runner takes a queued job, as GitHub hands it to the first runner of
	 * the repo with matching labels. Its run is in progress.
	 */
	startJob(jobId: number, runnerName: string): void {
		const job = this.#queued.find((each) => each.id === jobId);
		if (!job) throw new Error(`Job ${jobId} is not queued`);
		this.#queued = this.#queued.filter((each) => each !== job);
		this.#running.push({ ...job, runnerName });
		this.#setRun(job.repo, job.runId, "in_progress", null);
	}

	/**
	 * A running job ends. When it was the last job of its run, the run is
	 * completed with the job's conclusion.
	 */
	finishJob(jobId: number, conclusion: string): void {
		const job = this.#running.find((each) => each.id === jobId);
		if (!job) throw new Error(`Job ${jobId} is not running`);
		this.#running = this.#running.filter((each) => each !== job);
		const left = [...this.#queued, ...this.#running];
		if (!left.some((each) => each.runId === job.runId)) {
			this.#setRun(job.repo, job.runId, "completed", conclusion);
		}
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
		this.#queued = this.#queued.filter((job) => job.runId !== runId);
		this.#running = this.#running.filter((job) => job.runId !== runId);
		this.#setRun(repo, runId, "completed", "cancelled");
	}

	async rerunRun(repo: RepoName, runId: number): Promise<void> {
		this.#receive("rerunRun", repo, runId);
		this.#setRun(repo, runId, "queued", null);
	}

	async getRun(repo: RepoName, runId: number): Promise<RunResult> {
		this.#receive("getRun", repo, runId);
		const run = this.runs.get(runId);
		if (!run) throw notFound();
		return run;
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
