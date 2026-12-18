import type { WaitingJob } from "../../rules/queue.ts";
import type { RunnerRelease } from "../../rules/runner-update.ts";

/**
 * All of Backyard's contact with GitHub. The app gets one passed in, so tests
 * use `FakeGitHub` and a GitHub App can replace the personal token later: the
 * interface knows nothing about how a request is authenticated.
 *
 * The token needs these repository permissions on every repo Backyard serves
 * (see "GitHub access" in docs/github-access.md, and #13):
 *
 * | Permission     | Access         | Used by                                                                  |
 * | :------------- | :------------- | :----------------------------------------------------------------------- |
 * | Actions        | Read and write | `poll`, `getRun`, `getJob` (read); `cancelRun`, `rerunRun` (write)        |
 * | Administration | Read and write | `createJitRunner`, `createRegistrationToken`, `createRemoveToken`, `deleteRunner` |
 * | Secrets        | Read and write | `setRunnerStatusToken`: the repo's public key (read), the secret (write) |
 * | Metadata       | Read-only      | Every fine-grained token has it                                          |
 *
 * `runnerReleases`, `forget` and `rateLimit` need no permission. Every method throws a `GitHubError` when
 * GitHub refuses or cannot be reached. When an implementation cannot get its
 * credentials (`OctokitGitHub`'s `token` function throws, say because the
 * keychain is locked), that error reaches the caller unchanged: it is not a
 * `GitHubError`.
 */
export interface GitHub {
	/**
	 * The jobs of a repo's queued and in-progress runs that a Backyard runner
	 * can take: every label they ask for is one of its labels (`runnerCanTake`),
	 * so a fork's job on `Backyard` or `self-hosted` is listed for the trust
	 * check too. Every request is conditional, so a repo whose runs did not
	 * change costs no API budget and answers the previous result. The other
	 * jobs of those runs come with it, at no extra cost. Needs Actions: read.
	 */
	poll(repo: RepoName): Promise<RepoPoll>;
	/**
	 * A one-time (JIT) runner registration with the label `backyard`, for one
	 * job container. Fails closed: when GitHub gives the runner a label `poll`
	 * did not count with, the runner could take a job the trust check never
	 * saw, so the runner is deleted and the call throws a `GitHubError`; the
	 * next `poll` lists the jobs on that label. Needs Administration: write.
	 */
	createJitRunner(repo: RepoName, runnerName: string): Promise<JitRunner>;
	/**
	 * A token to register the repo's gate with `config.sh --token`. The gate's
	 * label, `backyard-gate` with no default labels, goes to `config.sh`, not
	 * to GitHub. Needs Administration: write.
	 */
	createRegistrationToken(repo: RepoName): Promise<RunnerToken>;
	/**
	 * A token to remove the repo's gate with `config.sh remove --token`.
	 * Needs Administration: write.
	 */
	createRemoveToken(repo: RepoName): Promise<RunnerToken>;
	/**
	 * Deletes a runner registration: a one-time runner that never got a job,
	 * or a gate whose folder is gone. Needs Administration: write.
	 */
	deleteRunner(repo: RepoName, runnerId: number): Promise<void>;
	/** Cancels a workflow run. Needs Actions: write. */
	cancelRun(repo: RepoName, runId: number): Promise<void>;
	/** Re-runs every job of a workflow run. Needs Actions: write. */
	rerunRun(repo: RepoName, runId: number): Promise<void>;
	/** A workflow run's status, result and link. Needs Actions: read. */
	getRun(repo: RepoName, runId: number): Promise<RunResult>;
	/**
	 * A job's status and result, the runner that took it and when it ran:
	 * which job a one-time runner ran, and how it ended. Needs Actions: read.
	 */
	getJob(repo: RepoName, jobId: number): Promise<JobDetails>;
	/**
	 * Sets the repo's `RUNNER_STATUS_TOKEN` secret to `value`, encrypted with
	 * the repo's public key as GitHub requires. Needs Secrets: read and write.
	 */
	setRunnerStatusToken(repo: RepoName, value: string): Promise<void>;
	/**
	 * The latest releases of the GitHub Actions runner (`actions/runner`, a
	 * public repo), without drafts and pre-releases, so the app can warn
	 * before the gates' runner is too old. Needs no permission.
	 */
	runnerReleases(): Promise<RunnerRelease[]>;
	/**
	 * Forgets what the adapter keeps about a repo, such as the answers its
	 * conditional requests compare with. For a repo removed from Backyard.
	 */
	forget(repo: RepoName): void;
	/**
	 * The API budget from the latest answer, so the app can poll more slowly
	 * when it runs low. Undefined before the first answer.
	 */
	rateLimit(): RateLimit | undefined;
}

/** A repo as `owner/name`. */
export type RepoName = string;

/** The label of the jobs Backyard runs, and of its one-time runners. */
export const JOB_LABEL = "backyard";

/** The secret `pick-runner` reads the repo's runners with. */
export const RUNNER_STATUS_SECRET = "RUNNER_STATUS_TOKEN";

/** What one poll of a repo found. */
export interface RepoPoll {
	/** The jobs waiting for a runner, which the trust check looks at. */
	queued: BackyardJob[];
	/** The jobs a runner has taken, with its name. */
	running: RunningJob[];
	/**
	 * The jobs of the same runs that a Backyard runner cannot take, such as
	 * those on a GitHub-hosted runner, queued, in progress or completed.
	 */
	others: OtherJob[];
}

/**
 * A job a Backyard runner can take, with what the trust check and the history
 * need of its run.
 */
export interface BackyardJob extends WaitingJob {
	name: string;
	runId: number;
	/** The workflow's name, `null` when GitHub names none. */
	workflowName: string | null;
	/** The branch the run is for, `null` when GitHub names none. */
	headBranch: string | null;
	/** The event that started the run, such as `push` or `pull_request`. */
	event: string;
	/**
	 * `owner/name` of the repo the run's code comes from: another repo for a
	 * fork pull request, `null` when GitHub names none.
	 */
	headRepository: string | null;
	/** The run's page on GitHub. */
	runUrl: string;
}

export interface RunningJob extends BackyardJob {
	/**
	 * The runner that took the job. A Backyard runner's name is its
	 * container's, so this tells which container runs the job; another
	 * self-hosted runner of the repo can have taken it too.
	 */
	runnerName: string | null;
	/** The job's steps as GitHub shows them so far, in their order. */
	steps: JobStep[];
}

/**
 * A job a Backyard runner cannot take, with the same facts of its run as a
 * Backyard job and how far it got.
 */
export interface OtherJob extends BackyardJob {
	/** Such as `queued`, `in_progress` or `completed`. */
	status: string;
	/** Such as `success`, `failure` or `cancelled`; `null` until it ends. */
	conclusion: string | null;
	startedAt: Date | null;
	completedAt: Date | null;
}

/** A step of a running job, as GitHub's jobs list shows it. */
export interface JobStep {
	/** Its place in the job, from 1. */
	number: number;
	name: string;
	/** Such as `queued`, `in_progress` or `completed`. */
	status: string;
	/** Such as `success`, `failure` or `skipped`; `null` until it ends. */
	conclusion: string | null;
	startedAt: Date | null;
	completedAt: Date | null;
}

export interface JitRunner {
	runnerId: number;
	/** Goes into the job container as `ACTIONS_RUNNER_INPUT_JITCONFIG`. */
	encodedJitConfig: string;
}

export interface RunnerToken {
	token: string;
	expiresAt: Date;
}

export interface RunResult {
	id: number;
	/** Such as `queued`, `in_progress` or `completed`. */
	status: string;
	/** Such as `success`, `failure` or `cancelled`; `null` until it ends. */
	conclusion: string | null;
	/** The run's page on GitHub. */
	url: string;
}

export interface JobDetails {
	id: number;
	/** Such as `queued`, `in_progress` or `completed`. */
	status: string;
	/** Such as `success`, `failure` or `cancelled`; `null` until it ends. */
	conclusion: string | null;
	/** The runner that took the job; `null` before one did. */
	runnerName: string | null;
	startedAt: Date | null;
	completedAt: Date | null;
}

export interface RateLimit {
	limit: number;
	remaining: number;
	/** When `remaining` goes back to `limit`. */
	resetAt: Date;
}

/**
 * GitHub refused a request or could not be reached. The message names the
 * request and GitHub's answer, never the token.
 */
export class GitHubError extends Error {
	override readonly name = "GitHubError";

	constructor(
		message: string,
		/** The HTTP status, or 0 when GitHub could not be reached. */
		readonly status: number,
		/**
		 * Set when GitHub refused the request for its rate limit: when to try
		 * again.
		 */
		readonly retryAt?: Date,
	) {
		super(message);
	}
}
