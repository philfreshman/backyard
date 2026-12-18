import { randomBytes } from "node:crypto";
import type { Clock } from "../adapters/clock/clock.ts";
import type { ContainerEngine } from "../adapters/docker/engine.ts";
import type { Gates } from "../adapters/gates/gates.ts";
import {
	type BackyardJob,
	type GitHub,
	GitHubError,
	type JobDetails,
	type RepoName,
	type RepoPoll,
	type RunningJob,
} from "../adapters/github/github.ts";
import type { KeepAwake } from "../adapters/keep-awake/keep-awake.ts";
import type { History, HistoryEntry } from "../adapters/storage/history.ts";
import type { JobFolders } from "../adapters/storage/job-folders.ts";
import type { JobLogs } from "../adapters/storage/job-logs.ts";
import type { RepoList } from "../adapters/storage/repo-list.ts";
import type { JobLoad } from "../rules/capacity.ts";
import { messageOf } from "../rules/errors.ts";
import { gateState } from "../rules/gate.ts";
import type { JobList } from "../rules/messages.ts";
import {
	jobLoad,
	jobsToStart,
	type QueueState,
	unclaimedJobs,
} from "../rules/queue.ts";
import { extraRunners } from "../rules/runners.ts";
import type { Settings } from "../rules/settings.ts";
import { isTrustedRun } from "../rules/trust.ts";
import { drainRuns } from "./drain.ts";
import { type GateDown, GateSync } from "./gate-sync.ts";
import { GitHubJobs } from "./github-jobs.ts";
import {
	drainedEntry,
	forkEntry,
	macEntry,
	type SeenJob,
} from "./job-record.ts";
import { type EndedCopy, JobRunner, type RunnerContext } from "./job-runner.ts";

type Repo = RepoList["repos"][number];

/** The adapters the job loop works with, passed in so tests can use fakes. */
export interface JobLoopAdapters {
	github: GitHub;
	engine: ContainerEngine;
	gates: Gates;
	history: History;
	jobLogs: JobLogs;
	jobFolders: JobFolders;
	clock: Clock;
	keepAwake: KeepAwake;
}

export interface JobLoopConfig {
	settings: Settings;
	repos: readonly Repo[];
}

/** What the job loop reports. */
export type LoopEvent =
	/**
	 * Docker became ready for jobs, or not: it stopped answering, or the job
	 * images could not be got.
	 */
	| { type: "docker"; ready: boolean }
	/** A job container started, with a one-time runner of `repo`. */
	| { type: "container-started"; name: string; repo: RepoName }
	/** A job ended and its history row was written. */
	| { type: "job-finished"; entry: HistoryEntry }
	| { type: "error"; message: string };

/** How long a runner without a job may wait before it counts as extra. */
const IDLE_GRACE_MS = 60_000;
/** How often the job folders' sizes are checked. */
const FOLDER_CHECK_MS = 10_000;
/** How often old job logs are deleted. */
const CLEANUP_MS = 60 * 60 * 1000;
/** How long after a failed `prepare` the next one is tried. */
const PREPARE_RETRY_MS = 60_000;
/** How long a job seen in no poll is still remembered. */
const FORGET_JOB_MS = 60 * 60 * 1000;
/** Jobs asked about for a runner that no poll showed with a job. */
const MAX_CANDIDATES = 10;
/** Tries, 2 s apart, to see a job completed after its container ended. */
const DETAIL_TRIES = 5;
const DETAIL_RETRY_MS = 2_000;
const MEGABYTE = 1024 * 1024;
const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * Backyard's job loop. Each `round` asks GitHub for the jobs waiting for the
 * Mac, cancels untrusted runs, starts a one-time runner and job container
 * per free slot, stops runners no job needs, and starts or stops the gates
 * as the capacity rules say. Each runner follows its job in the background
 * until its container is removed and the job's history row written (see
 * "One fresh container per job" in docs/job-flow.md). Rounds never overlap:
 * a round asked for during one is that same round.
 */
export class JobLoop {
	readonly #adapters: JobLoopAdapters;
	#config: JobLoopConfig;
	readonly #emit: (event: LoopEvent) => void;
	readonly #gateSync: GateSync;
	readonly #githubJobs: GitHubJobs;
	/** The runners, from their registration until their container is gone. */
	readonly #runners = new Map<string, JobRunner>();
	/** The last answer of each repo's poll. */
	readonly #polls = new Map<RepoName, RepoPoll>();
	/** The jobs the polls showed, by job id. */
	readonly #seen = new Map<number, SeenJob>();
	/** The untrusted jobs whose run was cancelled. */
	readonly #cancelledJobs = new Set<number>();
	/** The last error of each repo's poll, so it is reported once. */
	readonly #pollErrors = new Map<RepoName, string>();
	/** Containers whose removal failed, tried again each round. */
	readonly #toRemove = new Set<string>();
	/** Resolved at the next round that finds Docker ready. */
	#readyWaiters: Array<() => void> = [];
	#dockerReady: boolean | undefined;
	/** The leftovers were removed and the running containers adopted. */
	#adopted = false;
	#prepared = false;
	#preparedFailedAt = Number.NEGATIVE_INFINITY;
	#foldersCheckedAt = Number.NEGATIVE_INFINITY;
	#cleanedAt = Number.NEGATIVE_INFINITY;
	#retryAt: Date | undefined;
	/** When the latest poll answered. */
	#polledAt: Date | undefined;
	#stopping = false;
	/** I paused Backyard as a whole: no gate is online and no job starts. */
	#paused = false;
	#round: Promise<void> | undefined;

	constructor(
		adapters: JobLoopAdapters,
		config: JobLoopConfig,
		emit: (event: LoopEvent) => void,
	) {
		this.#adapters = adapters;
		this.#config = config;
		this.#emit = emit;
		this.#gateSync = new GateSync(adapters.gates, adapters.clock, (message) =>
			this.#reportError(message),
		);
		this.#githubJobs = new GitHubJobs({
			github: adapters.github,
			history: adapters.history,
			clock: adapters.clock,
			record: (entry) => this.#record(entry),
			reportError: (message) => this.#reportError(message),
		});
	}

	/** When GitHub asked the app to wait until, at the last round. */
	get retryAt(): Date | undefined {
		return this.#retryAt;
	}

	/** Docker answers and has the job images. */
	get dockerReady(): boolean {
		return this.#dockerReady === true;
	}

	/** Backyard as a whole is paused. */
	get paused(): boolean {
		return this.#paused;
	}

	/** The jobs the Mac holds, as the capacity rule counts them. */
	load(): JobLoad {
		return jobLoad(this.#queueState());
	}

	/**
	 * The job containers with the job each took, and the trusted jobs of the
	 * repos served that wait in GitHub's queue for the Mac, oldest first: as
	 * `load` counts them, without the jobs of paused repos and the jobs a
	 * runner was started for.
	 */
	jobs(): JobList {
		const running = [...this.#runners.values()].map((runner) => {
			const seen =
				runner.jobId === undefined ? undefined : this.#seen.get(runner.jobId);
			return {
				container: runner.name,
				repo: runner.repo,
				since: runner.startedAt,
				...(seen && { job: withoutRunner(seen.job) }),
				steps: seen && "steps" in seen.job ? seen.job.steps : [],
			};
		});
		return {
			running,
			waiting: unclaimedJobs(this.#queueState()),
		};
	}

	/**
	 * Pauses or resumes Backyard as a whole, and resolves once the gates
	 * are online or offline as that says.
	 */
	setPaused(paused: boolean): Promise<void> {
		this.#paused = paused;
		return this.#syncGates();
	}

	/**
	 * Serves `repos` from now on, and resolves once their gates are online
	 * or offline as the rules say. A repo whose Docker access changed loses
	 * its runners that have not taken a job, which were started with the
	 * old access; its next job gets a runner with the new one. A runner
	 * with a job keeps what it started with.
	 */
	async setRepos(repos: readonly Repo[]): Promise<void> {
		const before = this.#config.repos;
		this.#config = { ...this.#config, repos };
		const changed = repos.filter(({ name, dockerAccess }) =>
			before.some(
				(repo) => repo.name === name && repo.dockerAccess !== dockerAccess,
			),
		);
		await Promise.all([
			...changed.map(({ name }) => this.#stopIdleRunners(name)),
			this.#syncGates(),
		]);
	}

	/**
	 * Stops serving `repo`: stops its runners that have not taken a job, and
	 * removes its gate. Runners with a job run it to its end. Throws when
	 * the gate cannot be removed; the caller then serves the repo again with
	 * `setRepos`.
	 */
	async removeRepo(repo: RepoName): Promise<void> {
		this.#config = {
			...this.#config,
			repos: this.#config.repos.filter(({ name }) => name !== repo),
		};
		// A poll of the repo in flight may set its answer once more; that
		// answer only notes the jobs its runners took and cancels its
		// untrusted runs, and no job of a repo not served starts.
		this.#polls.delete(repo);
		this.#pollErrors.delete(repo);
		await Promise.all([
			this.#stopIdleRunners(repo),
			this.#gateSync.remove(repo),
		]);
	}

	/** Stops `repo`'s runners that have not taken a job. */
	async #stopIdleRunners(repo: RepoName): Promise<void> {
		const idle = [...this.#runners.values()].filter(
			(runner) =>
				runner.repo === repo &&
				runner.jobId === undefined &&
				!runner.stopRequested,
		);
		await Promise.all(idle.map((runner) => runner.stop()));
	}

	/**
	 * Works with `settings` from now on. A runner that runs keeps the
	 * settings it started with.
	 */
	setSettings(settings: Settings): Promise<void> {
		this.#config = { ...this.#config, settings };
		return this.#syncGates();
	}

	/** One round. A call during a round answers that round. */
	round(): Promise<void> {
		this.#round ??= this.#runRound().finally(() => {
			this.#round = undefined;
		});
		return this.#round;
	}

	/**
	 * Stops the loop: lets the Mac sleep again, waits for the round and the
	 * runner starts in flight, then stops every gate it started. Job
	 * containers that run stay, and the next start adopts them.
	 */
	async stop(): Promise<void> {
		this.#stopping = true;
		this.#adapters.keepAwake.set(false);
		this.#wakeReadyWaiters();
		// A failed round has been reported by whoever asked for it.
		await this.#round?.catch(() => undefined);
		await Promise.all(
			[...this.#runners.values()].map((runner) => runner.leave()),
		);
		await this.#gateSync.stopAll();
	}

	/**
	 * Sends the jobs that wait for the Mac to GitHub, once `stop` has taken
	 * the gates offline: polls every repo once more, cancels the run of each
	 * trusted queued job, re-runs it once GitHub has finished cancelling it,
	 * and records the jobs as drained. The re-run's pick job then finds the
	 * Mac offline. Takes at most 20 s, the poll included, and reports each
	 * run it could not finish. Jobs that run stay, unless a job of their run
	 * waits.
	 */
	async drain(): Promise<void> {
		const { github, clock } = this.#adapters;
		await drainRuns(() => this.#waitingRuns(), {
			github,
			clock,
			record: (jobs) => {
				for (const job of jobs) {
					const seen = this.#seen.get(job.id) as SeenJob;
					this.#record(drainedEntry(seen, clock.now()));
				}
			},
			reportError: (message) => this.#reportError(message),
		});
	}

	/**
	 * Polls every repo once more, and answers the runs with trusted jobs
	 * waiting for the Mac; a repo whose poll fails counts with its last one.
	 */
	async #waitingRuns() {
		await this.#poll();
		const waiting = this.#config.repos.flatMap(({ name }) =>
			this.#trustedQueued(name),
		);
		return byRun(waiting).map((jobs) => {
			const [{ repo, runId, runUrl }] = jobs as [BackyardJob];
			return { repo, runId, url: runUrl, jobs };
		});
	}

	async #runRound(): Promise<void> {
		if (this.#stopping) return;
		await this.#checkDocker();
		const fresh = await this.#poll();
		// As the pick jobs of the jobs this poll shows found the gates.
		const gatesDown = this.#gatesDown(fresh);
		this.#noteRunningJobs();
		const blocked = await this.#cancelUntrusted(fresh);
		await this.#stopExtraRunners(fresh, blocked);
		this.#startJobs(fresh, blocked);
		await this.#syncGates();
		await this.#followGitHubJobs(gatesDown);
		await this.#checkFolders();
		await this.#retryRemovals();
		await this.#deleteOldLogs();
	}

	// Docker

	/**
	 * Asks whether Docker answers. On the first answer, it removes the
	 * leftovers of an earlier run and adopts the containers that still run;
	 * then it prepares the images, before any job starts.
	 */
	async #checkDocker(): Promise<void> {
		const reachable = await this.#adapters.engine.isReachable();
		if (!reachable) this.#prepared = false;
		if (reachable && !this.#adopted) await this.#adoptOrReport();
		if (reachable && this.#adopted && !this.#prepared) await this.#prepare();
		this.#setDockerReady(reachable && this.#adopted && this.#prepared);
	}

	async #adoptOrReport(): Promise<void> {
		try {
			await this.#removeLeftoversAndAdopt();
			this.#adopted = true;
		} catch (error) {
			this.#reportError(
				`The containers of an earlier run could not be checked: ${messageOf(error)}`,
			);
		}
	}

	async #removeLeftoversAndAdopt(): Promise<void> {
		const { engine, jobFolders } = this.#adapters;
		await engine.removeLeftovers();
		const running = (await engine.listJobs()).filter((job) => job.running);
		await jobFolders.removeLeftovers(new Set(running.map((job) => job.name)));
		for (const container of running) {
			const runner = new JobRunner(
				container.name,
				container.repo,
				container.createdAt,
				this.#runnerContext(),
			);
			this.#runners.set(runner.name, runner);
			runner.adopt(container.runnerId);
		}
	}

	async #prepare(): Promise<void> {
		const now = this.#adapters.clock.now().getTime();
		if (now - this.#preparedFailedAt < PREPARE_RETRY_MS) return;
		try {
			await this.#adapters.engine.prepare();
			this.#prepared = true;
		} catch (error) {
			this.#preparedFailedAt = now;
			this.#reportError(
				`Docker could not get the job images: ${messageOf(error)}`,
			);
		}
	}

	#setDockerReady(ready: boolean): void {
		if (ready !== this.#dockerReady) {
			this.#dockerReady = ready;
			this.#emit({ type: "docker", ready });
		}
		if (ready) this.#wakeReadyWaiters();
	}

	#nextReadyRound(): Promise<void> {
		if (this.#stopping) return Promise.resolve();
		return new Promise((resolve) => this.#readyWaiters.push(resolve));
	}

	#wakeReadyWaiters(): void {
		const waiters = this.#readyWaiters;
		this.#readyWaiters = [];
		for (const wake of waiters) wake();
	}

	// GitHub

	/** Polls every repo at once, and answers the repos whose poll worked. */
	async #poll(): Promise<Set<RepoName>> {
		const fresh = new Set<RepoName>();
		this.#retryAt = undefined;
		await Promise.all(
			this.#config.repos.map(async ({ name }) => {
				try {
					const poll = await this.#adapters.github.poll(name);
					this.#polls.set(name, poll);
					this.#pollErrors.delete(name);
					fresh.add(name);
				} catch (error) {
					this.#pollFailed(name, error);
				}
			}),
		);
		this.#noteSeenJobs(fresh);
		return fresh;
	}

	#pollFailed(repo: RepoName, error: unknown): void {
		if (error instanceof GitHubError && error.retryAt) {
			if (!this.#retryAt || error.retryAt > this.#retryAt) {
				this.#retryAt = error.retryAt;
			}
		}
		const message = messageOf(error);
		if (this.#pollErrors.get(repo) === message) return;
		this.#pollErrors.set(repo, message);
		this.#reportError(`The jobs of ${repo} could not be read: ${message}`);
	}

	/** Remembers when each job was first seen, and forgets old ones. */
	#noteSeenJobs(fresh: ReadonlySet<RepoName>): void {
		const now = this.#adapters.clock.now();
		this.#polledAt = now;
		for (const repo of fresh) {
			const { queued, running } = this.#polls.get(repo) as RepoPoll;
			for (const job of [...queued, ...running]) {
				const seen = this.#seen.get(job.id);
				if (seen) Object.assign(seen, { job, lastSeen: now });
				else this.#seen.set(job.id, { job, firstSeen: now, lastSeen: now });
			}
		}
		const jobsOfRunners = new Set(
			[...this.#runners.values()].map((runner) => runner.jobId),
		);
		for (const [id, seen] of this.#seen) {
			const age = now.getTime() - seen.lastSeen.getTime();
			if (age > FORGET_JOB_MS && !jobsOfRunners.has(id)) {
				this.#seen.delete(id);
				this.#cancelledJobs.delete(id);
			}
		}
	}

	/** Why the gate of each repo is not online, by the repos in `fresh`. */
	#gatesDown(
		fresh: ReadonlySet<RepoName>,
	): Map<RepoName, GateDown | undefined> {
		return new Map(
			[...fresh].map((repo) => [repo, this.#gateSync.whyDown(repo)]),
		);
	}

	/**
	 * Follows the jobs of the polled runs that went to GitHub while the gate
	 * was not online, as `gatesDown` says, and records those that ended.
	 */
	async #followGitHubJobs(
		gatesDown: ReadonlyMap<RepoName, GateDown | undefined>,
	): Promise<void> {
		const polls = new Map(
			[...gatesDown.keys()].map((repo) => [
				repo,
				this.#polls.get(repo)?.others ?? [],
			]),
		);
		await this.#githubJobs.update(polls, (repo) => gatesDown.get(repo));
	}

	/** Notes which job each runner took, by the runner name GitHub shows. */
	#noteRunningJobs(): void {
		for (const { running } of this.#polls.values()) {
			for (const job of running) {
				const runner = job.runnerName && this.#runners.get(job.runnerName);
				if (runner) runner.jobId = job.id;
			}
		}
	}

	/**
	 * Cancels the run of every untrusted job that is queued or that one of
	 * the app's runners took, stops those runners, and writes each queued
	 * job to the history once. Answers the repos with an untrusted queued
	 * job: no runner starts there, because a runner takes any job of its repo.
	 */
	async #cancelUntrusted(fresh: ReadonlySet<RepoName>): Promise<Set<RepoName>> {
		const blocked = new Set<RepoName>();
		for (const repo of fresh) {
			const { queued, running } = this.#polls.get(repo) as RepoPoll;
			const untrustedQueued = queued.filter((job) => !isTrustedRun(job, repo));
			const untrustedTaken = running.filter(
				(job) => !isTrustedRun(job, repo) && this.#runnerOf(job) !== undefined,
			);
			if (untrustedQueued.length > 0) blocked.add(repo);
			await Promise.all(untrustedTaken.map((job) => this.#stopTaken(job)));
			const isQueued = (job: BackyardJob) => untrustedQueued.includes(job);
			for (const jobs of byRun([...untrustedQueued, ...untrustedTaken])) {
				await this.#cancel(jobs, isQueued);
			}
		}
		return blocked;
	}

	/** The app's runner that took `job`, if one did. */
	#runnerOf(job: RunningJob): JobRunner | undefined {
		return job.runnerName === null
			? undefined
			: this.#runners.get(job.runnerName);
	}

	/**
	 * Stops the runner that took an untrusted job before the app saw it
	 * queued; its history row comes when it ends, as for any job.
	 */
	async #stopTaken(job: RunningJob): Promise<void> {
		const runner = this.#runnerOf(job);
		if (runner === undefined || runner.stopRequested) return;
		this.#reportError(
			`${runner.name} took the untrusted job ${job.id} of ${job.runUrl} before the app saw it; it was stopped`,
		);
		await runner.stop();
	}

	/**
	 * Cancels the run of untrusted `jobs`, all of one run, unless it did for
	 * these jobs before, and records the queued ones. A re-run keeps the
	 * run's id but has new jobs, so it is cancelled again.
	 */
	async #cancel(
		jobs: readonly BackyardJob[],
		isQueued: (job: BackyardJob) => boolean,
	): Promise<void> {
		const { github, clock } = this.#adapters;
		const fresh = jobs.filter((job) => !this.#cancelledJobs.has(job.id));
		const [first] = fresh;
		if (first === undefined) return;
		try {
			await github.cancelRun(first.repo, first.runId);
		} catch (error) {
			this.#reportError(
				`The untrusted run ${first.runUrl} could not be cancelled: ${messageOf(error)}`,
			);
			return;
		}
		for (const job of fresh) {
			this.#cancelledJobs.add(job.id);
			if (isQueued(job)) {
				this.#record(forkEntry(this.#seen.get(job.id) as SeenJob, clock.now()));
			}
		}
	}

	// Runners

	/**
	 * Stops the runners without a job beyond the repo's queued jobs, after
	 * their grace, and at once every runner without a job in a repo with an
	 * untrusted job, a runner still starting included, before it can take
	 * that job.
	 */
	async #stopExtraRunners(
		fresh: ReadonlySet<RepoName>,
		blocked: ReadonlySet<RepoName>,
	): Promise<void> {
		const now = this.#adapters.clock.now();
		const stops: Array<Promise<void>> = [];
		for (const repo of fresh) {
			const withoutJob = [...this.#runners.values()].filter(
				(runner) =>
					runner.repo === repo &&
					runner.jobId === undefined &&
					!runner.stopRequested,
			);
			const extra = blocked.has(repo)
				? withoutJob
				: extraRunners(
						withoutJob.filter((runner) => runner.started),
						this.#trustedQueued(repo).length,
						now,
						IDLE_GRACE_MS,
					);
			stops.push(...extra.map((runner) => runner.stop()));
		}
		await Promise.all(stops);
	}

	/** Starts a runner for each job that may start now. */
	#startJobs(
		fresh: ReadonlySet<RepoName>,
		blocked: ReadonlySet<RepoName>,
	): void {
		if (this.#stopping || !this.#dockerReady) return;
		const startable = (job: BackyardJob) =>
			fresh.has(job.repo) && !blocked.has(job.repo);
		const state = this.#queueState();
		const jobs = jobsToStart(
			{ ...state, queued: state.queued.filter(startable) },
			this.#config.settings.capacity,
		);
		for (const job of jobs) this.#launch(job.repo);
	}

	#launch(repo: RepoName): void {
		const runner = new JobRunner(
			`backyard-${randomBytes(4).toString("hex")}`,
			repo,
			// The job it was started for was seen in that poll, not later.
			this.#polledAt ?? this.#adapters.clock.now(),
			this.#runnerContext(),
		);
		this.#runners.set(runner.name, runner);
		const dockerAccess =
			this.#config.repos.find(({ name }) => name === repo)?.dockerAccess ??
			false;
		void runner.launch(dockerAccess);
	}

	#runnerContext(): RunnerContext {
		const { github, engine, jobFolders, jobLogs, clock } = this.#adapters;
		return {
			github,
			engine,
			jobFolders,
			jobLogs,
			clock,
			settings: this.#config.settings,
			stopping: () => this.#stopping,
			nextReadyRound: () => this.#nextReadyRound(),
			containerStarted: (runner) => {
				this.#emit({
					type: "container-started",
					name: runner.name,
					repo: runner.repo,
				});
			},
			ended: (runner, copy) => this.#ended(runner, copy),
			removeLater: (name) => this.#toRemove.add(name),
			reportError: (message) => this.#reportError(message),
		};
	}

	/**
	 * A runner's container is gone: frees its slot at once, then records its
	 * job, which can take GitHub a few seconds to show completed.
	 */
	async #ended(runner: JobRunner, copy: EndedCopy | undefined): Promise<void> {
		this.#runners.delete(runner.name);
		const gatesSynced = this.#stopping ? undefined : this.#syncGates();
		if (runner.started) await this.#recordJob(runner, copy);
		await gatesSynced;
	}

	/**
	 * Writes the history row of the job the runner ran. A runner that ran
	 * none has its registration deleted, which GitHub keeps for it.
	 */
	async #recordJob(
		runner: JobRunner,
		copy: EndedCopy | undefined,
	): Promise<void> {
		const job = await this.#findJob(runner);
		if (job) {
			this.#record(
				macEntry({
					...job,
					stopped: runner.stopRequested,
					copy,
					now: this.#adapters.clock.now(),
				}),
			);
			return;
		}
		if (runner.jobId !== undefined) {
			this.#reportError(
				`The result of job ${runner.jobId} of ${runner.repo}, which ${runner.name} ran, could not be read from GitHub; the job has no history row`,
			);
		}
		await runner.deleteRegistration();
	}

	/**
	 * The job the runner ran, with GitHub's details: the one a poll showed
	 * with the runner, or else the one of the jobs of its repo seen since it
	 * started that GitHub says the runner took.
	 */
	async #findJob(
		runner: JobRunner,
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

	#candidates(runner: JobRunner): SeenJob[] {
		const taken = new Set(
			[...this.#runners.values()].map((other) => other.jobId),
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
		runner: JobRunner,
		jobId: number,
	): Promise<JobDetails | undefined> {
		for (let tries = 1; ; tries++) {
			const details = await this.#adapters.github
				.getJob(runner.repo, jobId)
				.catch(() => undefined);
			if (details && details.runnerName !== runner.name) return undefined;
			const last = tries >= DETAIL_TRIES || this.#stopping;
			if (last || details?.status === "completed") return details;
			await this.#adapters.clock.sleep(DETAIL_RETRY_MS);
		}
	}

	#record(entry: Parameters<History["add"]>[0]): void {
		try {
			const added = this.#adapters.history.add(entry);
			this.#emit({ type: "job-finished", entry: added });
		} catch (error) {
			this.#reportError(
				`The history could not record job ${entry.jobId}: ${messageOf(error)}`,
			);
		}
	}

	// Gates

	/**
	 * Brings each repo's gate online or offline, as the rules say, and keeps
	 * the Mac awake while a job runs or waits for it, when the setting says
	 * so, until the loop stops.
	 */
	#syncGates(): Promise<void> {
		const load = jobLoad(this.#queueState());
		this.#adapters.keepAwake.set(
			!this.#stopping &&
				this.#config.settings.app.keepAwake &&
				load.running + load.waiting > 0,
		);
		const app = {
			quitting: this.#stopping,
			paused: this.#paused,
			dockerReachable: this.#dockerReady === true,
		};
		const wanted = new Map(
			this.#config.repos.map((repo) => [
				repo.name,
				gateState({
					app,
					repoPaused: repo.paused,
					load,
					capacity: this.#config.settings.capacity,
				}),
			]),
		);
		return this.#gateSync.sync(wanted);
	}

	#queueState(): QueueState<BackyardJob> {
		const runners = [...this.#runners.values()];
		const runnersWithoutJob = new Map<RepoName, number>();
		for (const runner of runners) {
			if (runner.jobId !== undefined) continue;
			runnersWithoutJob.set(
				runner.repo,
				(runnersWithoutJob.get(runner.repo) ?? 0) + 1,
			);
		}
		return {
			queued: this.#config.repos.flatMap(({ name }) =>
				this.#trustedQueued(name),
			),
			running: runners.length,
			runnersWithoutJob,
			// While Backyard is paused, every repo is.
			pausedRepos: new Set(
				this.#config.repos
					.filter(({ paused }) => paused || this.#paused)
					.map(({ name }) => name),
			),
		};
	}

	/** The repo's queued jobs, untrusted ones left out. */
	#trustedQueued(repo: RepoName): BackyardJob[] {
		const queued = this.#polls.get(repo)?.queued ?? [];
		return queued.filter((job) => isTrustedRun(job, repo));
	}

	// Housekeeping

	/**
	 * Stops a job whose folder has grown over the limit: the job writes it
	 * straight onto the Mac's disk.
	 */
	async #checkFolders(): Promise<void> {
		const { clock, jobFolders } = this.#adapters;
		const now = clock.now().getTime();
		if (now - this.#foldersCheckedAt < FOLDER_CHECK_MS) return;
		this.#foldersCheckedAt = now;
		const limit = this.#config.settings.logs.maxJobFolderMegabytes;
		for (const runner of this.#runners.values()) {
			if (!runner.started || runner.stopRequested) continue;
			const size = await jobFolders.size(runner.name).catch(() => 0);
			if (size <= limit * MEGABYTE) continue;
			this.#reportError(
				`${runner.name} was stopped: its _diag folder grew over ${limit} MB`,
			);
			await runner.stop();
		}
	}

	async #retryRemovals(): Promise<void> {
		for (const name of this.#toRemove) {
			await this.#adapters.engine
				.removeJob(name)
				.then(() => this.#toRemove.delete(name))
				.catch(() => undefined);
		}
	}

	/** Deletes the job logs older than the setting, once an hour. */
	async #deleteOldLogs(): Promise<void> {
		const { clock, jobLogs, history } = this.#adapters;
		const now = clock.now().getTime();
		if (now - this.#cleanedAt < CLEANUP_MS) return;
		this.#cleanedAt = now;
		try {
			const keepMs = this.#config.settings.logs.keepDays * DAY_MS;
			history.forgetLogs(await jobLogs.deleteOlderThan(new Date(now - keepMs)));
		} catch (error) {
			this.#reportError(
				`Old job logs could not be deleted: ${messageOf(error)}`,
			);
		}
	}

	#reportError(message: string): void {
		this.#emit({ type: "error", message });
	}
}

/**
 * The job, without the runner that took it, which a list names already,
 * and without its steps, which it lists next to the job.
 */
function withoutRunner(job: BackyardJob | RunningJob): BackyardJob {
	if (!("runnerName" in job)) return job;
	const { runnerName: _taken, steps: _listed, ...rest } = job;
	return rest;
}

/** `jobs` grouped by their run. */
function byRun(jobs: readonly BackyardJob[]): BackyardJob[][] {
	const runs = new Map<number, BackyardJob[]>();
	for (const job of jobs) {
		runs.set(job.runId, [...(runs.get(job.runId) ?? []), job]);
	}
	return [...runs.values()];
}
