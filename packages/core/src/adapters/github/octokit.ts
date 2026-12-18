import { Octokit } from "@octokit/core";
import sodium from "libsodium-wrappers";
import { runnerCanTake } from "../../rules/labels.ts";
import type { RunnerRelease } from "../../rules/runner-update.ts";
import {
	type GitHub,
	GitHubError,
	type JitRunner,
	type JobDetails,
	type JobStep,
	JOB_LABEL,
	type BackyardJob,
	type OtherJob,
	type RateLimit,
	type RepoName,
	type RepoPoll,
	RUNNER_STATUS_SECRET,
	type RunnerToken,
	type RunningJob,
	type RunResult,
} from "./github.ts";

export interface OctokitGitHubOptions {
	/**
	 * Answers the token for a call to `repo`, before each call: the personal
	 * token from storage now, or later the installation token of the GitHub
	 * App for the repo's owner. A new token takes effect at the next call. It
	 * goes only into the `authorization` header, never into an error or a log.
	 * An error it throws reaches the caller unchanged.
	 */
	token: (repo: RepoName) => string | Promise<string>;
	/**
	 * The labels Backyard's one-time runners are known to have, on top of
	 * `self-hosted` and `backyard`. The app can store the labels the adapter
	 * learns (each named in a `generate-jitconfig` error) and pass them in
	 * after a restart, so the poll lists those jobs from the first round.
	 */
	runnerLabels?: readonly string[];
	/** Replaces `fetch`, for tests. */
	fetch?: typeof fetch;
	/**
	 * How long a request may go without GitHub's answer before it is given
	 * up as "could not reach GitHub". Default 30 s.
	 */
	requestTimeoutMs?: number;
}

const PER_PAGE = 100;

/** Where the GitHub Actions runner is released. */
const RUNNER_REPO = "actions/runner";

/** How long a request waits for GitHub's answer by default. */
const REQUEST_TIMEOUT_MS = 30_000;

type Headers = Record<string, string>;

type ResponseHeaders = Record<string, string | number | undefined>;

/** What this adapter reads of an Octokit response. */
interface Answer<Data> {
	data: Data;
	headers: ResponseHeaders;
}

/** A request to GitHub, sent with the given headers. */
type Call<Data> = (headers: Headers) => Promise<Answer<Data>>;

/** One page of a list, as GitHub last answered it. */
interface Page<Item> {
	etag: string | undefined;
	items: Item[];
	more: boolean;
}

/**
 * The pages of one repo's poll. A poll starts from the pages of the last poll
 * that worked, and keeps only those it asked for again, so the pages of runs
 * that have ended are forgotten.
 */
interface Poll {
	token: string;
	previous: ReadonlyMap<string, Page<unknown>>;
	next: Map<string, Page<unknown>>;
}

// GitHub's API description types ids as `number | bigint`; JSON gives numbers.
interface Run {
	id: number | bigint;
	name?: string | null;
	head_branch: string | null;
	event: string;
	html_url: string;
	head_repository?: { full_name: string } | null;
}

interface Job {
	id: number | bigint;
	name: string;
	status: string;
	conclusion: string | null;
	labels: string[];
	created_at: string;
	started_at: string | null;
	completed_at: string | null;
	runner_name: string | null;
	steps?: Step[];
}

interface Step {
	number: number;
	name: string;
	status: string;
	conclusion: string | null;
	started_at?: string | null;
	completed_at?: string | null;
}

export class OctokitGitHub implements GitHub {
	readonly #octokit: Octokit;
	readonly #token: (repo: RepoName) => string | Promise<string>;
	readonly #pages = new Map<RepoName, ReadonlyMap<string, Page<unknown>>>();
	/**
	 * How often each repo was forgotten, so a poll that ends after
	 * `forget(repo)` does not store the repo's pages again.
	 */
	readonly #forgotten = new Map<RepoName, number>();
	/**
	 * The labels of Backyard's one-time runners, lower case. GitHub's docs
	 * show a `generate-jitconfig` answer whose runner has the read-only label
	 * `self-hosted` next to the custom ones, so the poll starts from
	 * `self-hosted`, `backyard` and the labels the caller passes in.
	 * `createJitRunner` refuses a runner with any other label and adds it here.
	 */
	readonly #runnerLabels: Set<string>;
	#rateLimit: RateLimit | undefined;

	constructor(options: OctokitGitHubOptions) {
		this.#token = options.token;
		this.#runnerLabels = new Set(
			["self-hosted", JOB_LABEL, ...(options.runnerLabels ?? [])].map((label) =>
				label.toLowerCase(),
			),
		);
		// Octokit and its request function log to the console by default.
		// Nothing they log is needed, and the adapter's errors say what went
		// wrong.
		const log = { debug: quiet, info: quiet, warn: quiet, error: quiet };
		const send = withTimeLimit(
			options.fetch,
			options.requestTimeoutMs ?? REQUEST_TIMEOUT_MS,
		);
		this.#octokit = new Octokit({ log, request: { fetch: send, log } });
	}

	forget(repo: RepoName): void {
		this.#pages.delete(repo);
		this.#forgotten.set(repo, (this.#forgotten.get(repo) ?? 0) + 1);
	}

	rateLimit(): RateLimit | undefined {
		return this.#rateLimit;
	}

	async poll(repo: RepoName): Promise<RepoPoll> {
		const where = params(repo);
		const generation = this.#forgotten.get(repo);
		const poll: Poll = {
			token: await this.#token(repo),
			previous: this.#pages.get(repo) ?? new Map(),
			next: new Map(),
		};
		const lists = await Promise.all(
			(["queued", "in_progress"] as const).map((status) =>
				this.#allPages(
					poll,
					`runs?status=${status}`,
					(page) => (headers) =>
						this.#octokit.request("GET /repos/{owner}/{repo}/actions/runs", {
							...where,
							status,
							per_page: PER_PAGE,
							page: pageParam(page),
							headers,
						}),
					(data): Run[] => data.workflow_runs,
				),
			),
		);
		const runs = new Map(lists.flat().map((run) => [Number(run.id), run]));
		const jobs = await Promise.all(
			[...runs].map(async ([runId, run]) => {
				const list = await this.#allPages(
					poll,
					`runs/${runId}/jobs`,
					(page) => (headers) =>
						this.#octokit.request(
							"GET /repos/{owner}/{repo}/actions/runs/{run_id}/jobs",
							{
								...where,
								run_id: runId,
								per_page: PER_PAGE,
								page: pageParam(page),
								headers,
							},
						),
					(data): Job[] => data.jobs,
				);
				// A job can move to the next page between two requests.
				const byId = new Map(list.map((job) => [Number(job.id), job]));
				return [...byId.values()].map((job) => ({
					job,
					run: { ...run, id: runId },
				}));
			}),
		);
		if (this.#forgotten.get(repo) === generation) {
			this.#pages.set(repo, poll.next);
		}
		const runnerLabels = [...this.#runnerLabels];
		const all = jobs.flat();
		const ours = all.filter(({ job }) =>
			runnerCanTake(job.labels, runnerLabels),
		);
		return {
			queued: ours
				.filter(({ job }) => job.status === "queued")
				.map(({ job, run }) => backyardJob(repo, run, job)),
			running: ours
				.filter(({ job }) => job.status === "in_progress")
				.map(({ job, run }) => runningJob(repo, run, job)),
			others: all
				.filter(({ job }) => !runnerCanTake(job.labels, runnerLabels))
				.map(({ job, run }) => otherJob(repo, run, job)),
		};
	}

	async createJitRunner(
		repo: RepoName,
		runnerName: string,
	): Promise<JitRunner> {
		const data = await this.#call(repo, (headers) =>
			this.#octokit.request(
				"POST /repos/{owner}/{repo}/actions/runners/generate-jitconfig",
				{
					...params(repo),
					name: runnerName,
					// The runner group every repo has: "Default".
					runner_group_id: 1,
					labels: [JOB_LABEL],
					work_folder: "_work",
					headers,
				},
			),
		);
		const runnerId = Number(data.runner.id);
		const unknown = (data.runner.labels ?? [])
			.map((label) => label.name.toLowerCase())
			.filter((label) => !this.#runnerLabels.has(label));
		if (unknown.length > 0) {
			await this.#refuseRunner(repo, runnerId, unknown);
		}
		return {
			runnerId,
			encodedJitConfig: data.encoded_jit_config,
		};
	}

	/**
	 * Fails closed on a runner with labels the poll did not know: it could take
	 * a job on them that the trust check never saw. Learns the labels, deletes
	 * the runner as far as GitHub lets it, and throws, so the next poll lists
	 * those jobs before any runner exists that can take them.
	 */
	async #refuseRunner(
		repo: RepoName,
		runnerId: number,
		labels: string[],
	): Promise<never> {
		for (const label of labels) this.#runnerLabels.add(label);
		await this.deleteRunner(repo, runnerId).catch(() => undefined);
		const { owner, repo: name } = params(repo);
		throw new GitHubError(
			`POST /repos/${owner}/${name}/actions/runners/generate-jitconfig made runner ${runnerId} with labels not known yet (${labels.join(", ")}); deleted it, so the trust check sees their jobs first`,
			201,
		);
	}

	async createRegistrationToken(repo: RepoName): Promise<RunnerToken> {
		const data = await this.#call(repo, (headers) =>
			this.#octokit.request(
				"POST /repos/{owner}/{repo}/actions/runners/registration-token",
				{ ...params(repo), headers },
			),
		);
		return { token: data.token, expiresAt: new Date(data.expires_at) };
	}

	async createRemoveToken(repo: RepoName): Promise<RunnerToken> {
		const data = await this.#call(repo, (headers) =>
			this.#octokit.request(
				"POST /repos/{owner}/{repo}/actions/runners/remove-token",
				{ ...params(repo), headers },
			),
		);
		return { token: data.token, expiresAt: new Date(data.expires_at) };
	}

	async deleteRunner(repo: RepoName, runnerId: number): Promise<void> {
		await this.#call(repo, (headers) =>
			this.#octokit.request(
				"DELETE /repos/{owner}/{repo}/actions/runners/{runner_id}",
				{ ...params(repo), runner_id: runnerId, headers },
			),
		);
	}

	async cancelRun(repo: RepoName, runId: number): Promise<void> {
		await this.#call(repo, (headers) =>
			this.#octokit.request(
				"POST /repos/{owner}/{repo}/actions/runs/{run_id}/cancel",
				{ ...params(repo), run_id: runId, headers },
			),
		);
	}

	async rerunRun(repo: RepoName, runId: number): Promise<void> {
		await this.#call(repo, (headers) =>
			this.#octokit.request(
				"POST /repos/{owner}/{repo}/actions/runs/{run_id}/rerun",
				{ ...params(repo), run_id: runId, headers },
			),
		);
	}

	async getRun(repo: RepoName, runId: number): Promise<RunResult> {
		const data = await this.#call(repo, (headers) =>
			this.#octokit.request("GET /repos/{owner}/{repo}/actions/runs/{run_id}", {
				...params(repo),
				run_id: runId,
				headers,
			}),
		);
		return {
			id: Number(data.id),
			status: data.status ?? "unknown",
			conclusion: data.conclusion,
			url: data.html_url,
		};
	}

	async getJob(repo: RepoName, jobId: number): Promise<JobDetails> {
		const data = await this.#call(repo, (headers) =>
			this.#octokit.request("GET /repos/{owner}/{repo}/actions/jobs/{job_id}", {
				...params(repo),
				job_id: jobId,
				headers,
			}),
		);
		return {
			id: Number(data.id),
			status: data.status,
			conclusion: data.conclusion,
			runnerName: data.runner_name,
			startedAt: dateOrNull(data.started_at),
			completedAt: dateOrNull(data.completed_at),
		};
	}

	async setRunnerStatusToken(repo: RepoName, value: string): Promise<void> {
		const key = await this.#call(repo, (headers) =>
			this.#octokit.request(
				"GET /repos/{owner}/{repo}/actions/secrets/public-key",
				{ ...params(repo), headers },
			),
		);
		const encrypted = await seal(value, key.key);
		await this.#call(repo, (headers) =>
			this.#octokit.request(
				"PUT /repos/{owner}/{repo}/actions/secrets/{secret_name}",
				{
					...params(repo),
					secret_name: RUNNER_STATUS_SECRET,
					encrypted_value: encrypted,
					key_id: key.key_id,
					headers,
				},
			),
		);
	}

	async runnerReleases(): Promise<RunnerRelease[]> {
		const data = await this.#call(RUNNER_REPO, (headers) =>
			this.#octokit.request("GET /repos/{owner}/{repo}/releases", {
				...params(RUNNER_REPO),
				// About a year of releases: a pin older than all of them would get
				// a later deadline than the real one, which a build that old has
				// long passed anyway.
				per_page: 30,
				headers,
			}),
		);
		return data.flatMap((release) =>
			release.draft || release.prerelease || !release.published_at
				? []
				: [
						{
							version: release.tag_name.replace(/^v/, ""),
							publishedAt: new Date(release.published_at),
						},
					],
		);
	}

	/** Sends one request about `repo` that is not conditional; answers its data. */
	async #call<Data>(repo: RepoName, call: Call<Data>): Promise<Data> {
		const answer = await this.#send(await this.#token(repo), call);
		return answer.data;
	}

	/** Every page of a list, each asked for with its last ETag. */
	async #allPages<Data, Item>(
		poll: Poll,
		key: string,
		load: (page: number) => Call<Data>,
		read: (data: Data) => Item[],
	): Promise<Item[]> {
		const items: Item[] = [];
		for (let number = 1; ; number++) {
			const pageKey = `${key}&page=${number}`;
			const cached = poll.previous.get(pageKey) as Page<Item> | undefined;
			const page = await this.#send(
				poll.token,
				load(number),
				cached?.etag,
			).then(
				(answer): Page<Item> => ({
					etag: header(answer.headers, "etag"),
					items: read(answer.data),
					more: hasNextPage(header(answer.headers, "link")),
				}),
				(error: unknown) => {
					if (cached && error instanceof GitHubError && error.status === 304) {
						// The list can have grown past a full page without changing it.
						const full = cached.items.length >= PER_PAGE;
						return { ...cached, more: cached.more || full };
					}
					throw error;
				},
			);
			poll.next.set(pageKey, page);
			items.push(...page.items);
			if (!page.more) return items;
		}
	}

	/**
	 * Sends a request, conditional when `etag` is given, and keeps the rate
	 * limit of its answer. Every error becomes a `GitHubError` without the
	 * token; "not modified" is one with status 304.
	 */
	async #send<Data>(
		token: string,
		call: Call<Data>,
		etag?: string,
	): Promise<Answer<Data>> {
		const headers: Headers = { authorization: `bearer ${token}` };
		if (etag) headers["if-none-match"] = etag;
		try {
			const answer = await call(headers);
			this.#readRateLimit(answer.headers);
			return answer;
		} catch (error) {
			const failed = asRequestError(error);
			if (failed.response) this.#readRateLimit(failed.response.headers);
			throw toGitHubError(failed, token);
		}
	}

	#readRateLimit(headers: ResponseHeaders): void {
		const limit = Number(header(headers, "x-ratelimit-limit"));
		const remaining = Number(header(headers, "x-ratelimit-remaining"));
		const reset = Number(header(headers, "x-ratelimit-reset"));
		if ([limit, remaining, reset].every(Number.isFinite)) {
			this.#rateLimit = { limit, remaining, resetAt: new Date(reset * 1000) };
		}
	}
}

function backyardJob(
	repo: RepoName,
	run: Run & { id: number },
	job: Job,
): BackyardJob {
	return {
		id: Number(job.id),
		repo,
		name: job.name,
		queuedAt: new Date(job.created_at),
		runId: run.id,
		workflowName: run.name ?? null,
		headBranch: run.head_branch,
		event: run.event,
		headRepository: run.head_repository?.full_name ?? null,
		runUrl: run.html_url,
	};
}

function runningJob(
	repo: RepoName,
	run: Run & { id: number },
	job: Job,
): RunningJob {
	return {
		...backyardJob(repo, run, job),
		runnerName: job.runner_name,
		steps: (job.steps ?? []).map(jobStep),
	};
}

function otherJob(
	repo: RepoName,
	run: Run & { id: number },
	job: Job,
): OtherJob {
	return {
		...backyardJob(repo, run, job),
		status: job.status,
		conclusion: job.conclusion,
		// A queued job has not started, whatever `started_at` says.
		startedAt: job.status === "queued" ? null : dateOrNull(job.started_at),
		completedAt: dateOrNull(job.completed_at),
	};
}

function jobStep(step: Step): JobStep {
	return {
		number: step.number,
		name: step.name,
		status: step.status,
		conclusion: step.conclusion,
		startedAt: dateOrNull(step.started_at ?? null),
		completedAt: dateOrNull(step.completed_at ?? null),
	};
}

function dateOrNull(value: string | null): Date | null {
	return value === null ? null : new Date(value);
}

/**
 * `fetch` that gives up when GitHub has not answered within `limitMs`, so no
 * caller waits for good. A request Octokit cancels itself still is.
 */
function withTimeLimit(
	send: typeof fetch | undefined,
	limitMs: number,
): typeof fetch {
	return async (input, init) => {
		const limit = AbortSignal.timeout(limitMs);
		const signal = init?.signal ? AbortSignal.any([init.signal, limit]) : limit;
		try {
			return await (send ?? fetch)(input, { ...init, signal });
		} catch (error) {
			if (limit.aborted) {
				throw new Error(`no answer within ${limitMs / 1000} s`);
			}
			throw error;
		}
	};
}

/** GitHub asks to wait at least this long after a secondary rate limit. */
const SECONDARY_RATE_LIMIT_WAIT_MS = 60_000;

function quiet(): void {}

/** What this adapter reads of an Octokit `RequestError`. */
interface RequestError {
	status: number;
	message: string;
	request?: { method?: string; url?: string };
	response?: { headers: ResponseHeaders; data?: unknown };
}

function asRequestError(error: unknown): RequestError {
	if (typeof error === "object" && error !== null && "status" in error) {
		return error as RequestError;
	}
	return { status: 0, message: String(error) };
}

/**
 * The error for a failed request: the request, then GitHub's message or why
 * GitHub could not be reached, with every copy of the token replaced.
 */
function toGitHubError(error: RequestError, token: string): GitHubError {
	const redact = (text: string) =>
		token ? text.replaceAll(token, "[REDACTED]") : text;
	const what = describeRequest(error);
	const { response, status } = error;
	if (!response) {
		return new GitHubError(
			redact(`${what} could not reach GitHub: ${error.message}`),
			0,
		);
	}
	const reason = githubMessage(response.data) ?? error.message;
	const message = redact(`${what} answered ${status}: ${reason}`);
	return new GitHubError(
		message,
		status,
		retryAt(status, response.headers, message),
	);
}

/** Method, path and query of a request: no headers, so no token. */
function describeRequest({ request }: RequestError): string {
	if (!request?.url) return "A request to GitHub";
	const { pathname, search } = new URL(request.url);
	return `${request.method} ${pathname}${search}`;
}

function githubMessage(data: unknown): string | undefined {
	if (typeof data !== "object" || data === null) return undefined;
	const { message } = data as { message?: unknown };
	return typeof message === "string" ? message : undefined;
}

/**
 * When to try again after a rate limit, as GitHub's docs say: after
 * `retry-after`, else at the reset when the budget is used up, else after a
 * minute for a secondary rate limit. `undefined` for any other refusal.
 */
function retryAt(
	status: number,
	headers: ResponseHeaders,
	message: string,
): Date | undefined {
	if (status !== 403 && status !== 429) return undefined;
	const retryAfter = Number(header(headers, "retry-after"));
	if (Number.isFinite(retryAfter)) {
		return new Date(Date.now() + retryAfter * 1000);
	}
	const usedUp = header(headers, "x-ratelimit-remaining") === "0";
	const reset = Number(header(headers, "x-ratelimit-reset"));
	if (usedUp && reset > 0) return new Date(reset * 1000);
	if (usedUp || status === 429 || /rate limit/i.test(message)) {
		return new Date(Date.now() + SECONDARY_RATE_LIMIT_WAIT_MS);
	}
	return undefined;
}

function header(headers: ResponseHeaders, name: string): string | undefined {
	const value = headers[name];
	return value === undefined ? undefined : String(value);
}

function hasNextPage(link: string | undefined): boolean {
	return link?.includes('rel="next"') ?? false;
}

/** The path parameters of a repo. */
function params(repo: RepoName): { owner: string; repo: string } {
	const [owner = "", name = ""] = repo.split("/");
	return { owner, repo: name };
}

/**
 * Encrypts a secret's value for GitHub: a libsodium sealed box with the
 * repo's public key, both in base64.
 */
async function seal(value: string, publicKey: string): Promise<string> {
	await sodium.ready;
	const { ORIGINAL } = sodium.base64_variants;
	const sealed = sodium.crypto_box_seal(
		sodium.from_string(value),
		sodium.from_base64(publicKey, ORIGINAL),
	);
	return sodium.to_base64(sealed, ORIGINAL);
}

/** The first page goes without `page`, the URL the spike polled with. */
function pageParam(page: number): number | undefined {
	return page === 1 ? undefined : page;
}
