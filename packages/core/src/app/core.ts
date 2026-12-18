import { ContainerEngineError } from "../adapters/docker/engine.ts";
import {
	type GateEvent,
	type GateState,
	RUNNER_VERSION,
} from "../adapters/gates/gates.ts";
import type { RepoName } from "../adapters/github/github.ts";
import type { LoginItem } from "../adapters/login-item/login-item.ts";
import type { HistoryPage, HistoryQuery } from "../adapters/storage/history.ts";
import type { LogLines } from "../adapters/storage/job-logs.ts";
import type { RepoList } from "../adapters/storage/repo-list.ts";
import type { Store } from "../adapters/storage/store.ts";
import type { TokenName, Tokens } from "../adapters/storage/tokens.ts";
import { messageOf } from "../rules/errors.ts";
import type { JobList, Status } from "../rules/messages.ts";
import { nextRoundDelay } from "../rules/polling.ts";
import { type RunnerUpdate, runnerUpdate } from "../rules/runner-update.ts";
import {
	changeSettings,
	settingsSchema,
	type Settings,
	type SettingsChange,
} from "../rules/settings.ts";
import { JobLoop, type JobLoopAdapters, type LoopEvent } from "./job-loop.ts";

type Repo = RepoList["repos"][number];

/** The adapters core works with, passed in so tests can use fakes. */
export interface CoreAdapters extends JobLoopAdapters {
	settings: Store<Settings>;
	repos: Store<RepoList>;
	tokens: Tokens;
	loginItem: LoginItem;
	/**
	 * Asks the app to quit, the way its Quit menu item does: Electron's
	 * `app.quit`, which stops core before the app ends.
	 */
	quitApp: () => void;
}

/** What core reports, for the console now and the window and CLI later. */
export type CoreEvent =
	/** A gate's state changed. */
	| ({ type: "gate" } & GateEvent)
	/**
	 * A stored file could not be read, because it is broken or in an old
	 * format: core runs with the defaults, and the file was moved to `backup`.
	 */
	| { type: "unreadable-file"; backup: string }
	/** Docker, a container or a job changed, or something went wrong. */
	| LoopEvent;

/** Why core refused a change, for the window and the CLI. */
export type CoreErrorCode =
	/** Core is still starting, could not start, or is stopping. */
	| "not-running"
	/** The repo is not one Backyard serves. */
	| "unknown-repo"
	/** The repo is one Backyard serves already. */
	| "repo-exists"
	/** Adding a repo needs the value of `RUNNER_STATUS_TOKEN`, which is not set. */
	| "no-runner-status-token"
	/** The settings would not fit together, or one is out of range. */
	| "invalid-settings"
	/** A job of the repo runs, so its cache cannot be cleared. */
	| "cache-in-use";

/** A change core refused, with a message for me. */
export class CoreError extends Error {
	override readonly name = "CoreError";

	constructor(
		readonly code: CoreErrorCode,
		message: string,
	) {
		super(message);
	}
}

/** What `setToken` answers. */
export interface SetTokenResult {
	/** The repos whose `RUNNER_STATUS_TOKEN` could not be set, and why. */
	failedRepos: Array<{ repo: RepoName; message: string }>;
}

/** How often core asks GitHub for the runner's releases. */
const RUNNER_CHECK_MS = 12 * 60 * 60 * 1000;

/** When to ask again after a check failed. */
const RUNNER_RETRY_MS = 60 * 60 * 1000;

/** Where core is in its life. */
type CoreState =
	| { name: "starting" }
	| { name: "running" }
	| { name: "failed"; message: string }
	| { name: "stopping" };

/**
 * Backyard's core, as the app hosts it: started once the app is ready,
 * stopped before it quits. It runs the job loop, a round every few seconds
 * (setting), slower when GitHub's API budget runs low.
 */
export class Core {
	readonly #adapters: CoreAdapters;
	#loop: JobLoop | undefined;
	/** The rounds, which `stop` waits for. */
	#rounds: Promise<void> = Promise.resolve();
	/** Ends the sleep between two rounds when core stops. */
	readonly #wake = new AbortController();
	/** `stop` was called: no step of `start` begins any more. */
	#stopping = false;
	/** The stop, once `stop` was called. */
	#stopped: Promise<void> | undefined;
	/** The last `start`, which `stop` waits for. */
	#starting: Promise<void> = Promise.resolve();
	readonly #listeners = new Set<(event: CoreEvent) => void>();
	/** The last change, such as a pause, which the next one waits for. */
	#changes: Promise<unknown> = Promise.resolve();
	#state: CoreState = { name: "starting" };
	/** The settings, as `settings.json` holds them. */
	#settings: Settings = settingsSchema.parse({});
	/** The repos Backyard serves, as the repo list holds them. */
	#repos: Repo[] = [];
	/** Each gate's state, as its last event said. */
	readonly #gateStates = new Map<RepoName, GateState>();
	/** The runner update the gates need, as the last check found. */
	#runnerUpdate: RunnerUpdate | undefined;
	/** When to ask GitHub for the runner's releases next, in ms since 1970. */
	#runnerCheckAt = 0;

	constructor(adapters: CoreAdapters) {
		this.#adapters = adapters;
		adapters.gates.onEvent((event) => {
			this.#gateStates.set(event.repo, event.state);
			this.#emit({ type: "gate", ...event });
		});
	}

	/**
	 * Loads the settings and the repo list, stops the gates left over from
	 * an earlier run, installs the runner program and starts the job loop,
	 * whose rounds run in the background. Throws when the leftovers cannot
	 * be stopped or the runner cannot be installed. Once `stop` was called,
	 * it ends after the step it is in.
	 */
	start(): Promise<void> {
		this.#starting = this.#start().then(
			() => {
				if (this.#state.name === "starting") this.#state = { name: "running" };
			},
			(error: unknown) => {
				if (this.#state.name === "starting") {
					this.#state = { name: "failed", message: messageOf(error) };
				}
				throw error;
			},
		);
		return this.#starting;
	}

	/**
	 * Stops the job loop and every gate it started, and resolves once all of
	 * them have ended, so GitHub shows them offline. First it waits for the
	 * step of `start` in flight, such as the runner's download, and for the
	 * round and the change (such as adding a repo) in flight, so no step is
	 * cut off when the app quits; no step starts after it was called. Job
	 * containers that run stay, and the next start adopts them. A gate that
	 * cannot stop is an `error` event; its watchdog still stops it when the
	 * app ends. With drain on quit, it then sends the jobs that wait for the
	 * Mac to GitHub (see `JobLoop.drain`). A second call answers the first.
	 */
	stop(): Promise<void> {
		this.#stopped ??= this.#stop();
		return this.#stopped;
	}

	async #stop(): Promise<void> {
		this.#stopping = true;
		this.#state = { name: "stopping" };
		this.#wake.abort();
		// The host has reported a failed start already.
		await this.#starting.catch(() => undefined);
		await this.#rounds;
		// A change in flight, such as adding a repo, ends first.
		await this.#changes;
		await this.#loop?.stop();
		if (this.#settings.app.drainOnQuit) await this.#loop?.drain();
	}

	/**
	 * Where core is, whether Docker is ready, the capacity in use, the
	 * settings and each repo with its gate.
	 */
	status(): Status {
		const state = this.#state;
		const loop = this.#loop;
		return {
			state: state.name,
			...(state.name === "failed" && { error: state.message }),
			paused: loop?.paused ?? false,
			dockerReady: loop?.dockerReady ?? false,
			images: this.#adapters.engine.images,
			load: loop?.load() ?? { running: 0, waiting: 0 },
			settings: this.#settings,
			startAtLogin: this.#adapters.loginItem.isOn(),
			repos: this.#repos.map((repo) => ({
				...repo,
				gate: this.#gateStates.get(repo.name) ?? "offline",
			})),
			// With no repo there are no gates to update.
			runnerUpdate: (this.#repos.length > 0 && this.#runnerUpdate) || null,
		};
	}

	/** The job containers and the jobs waiting for the Mac. */
	jobs(): JobList {
		return this.#loop?.jobs() ?? { running: [], waiting: [] };
	}

	/**
	 * The whole lines of the log of the job `container` runs or ran, from
	 * byte `from` on, as far as Backyard has copied it. Answers while core
	 * starts too: the logs are files of their own.
	 */
	jobLog(container: string, from: number): Promise<LogLines> {
		return this.#adapters.jobLogs.read(container, from);
	}

	/**
	 * A page of the finished jobs that match `query`, newest first, how many
	 * match, and every repo the history holds jobs of. Answers while core
	 * starts too: the history is a file of its own.
	 */
	history(query: HistoryQuery): HistoryPage & { repos: RepoName[] } {
		const { history } = this.#adapters;
		return { ...history.list(query), repos: history.repos() };
	}

	/**
	 * Adds `repo`: sets its `RUNNER_STATUS_TOKEN` secret, registers its gate
	 * and keeps it in the repo list; its gate then comes online as the rules
	 * say. Answers the repo as the list holds it. When the list cannot be
	 * saved, it removes the gate again; the secret stays, which does no harm.
	 */
	addRepo(name: RepoName, options: { dockerAccess: boolean }): Promise<Repo> {
		return this.#change(async (loop) => {
			if (this.#repos.some((repo) => sameRepo(repo.name, name))) {
				throw new CoreError("repo-exists", `Backyard serves ${name} already`);
			}
			const { github, gates } = this.#adapters;
			await github.setRunnerStatusToken(name, await this.#runnerStatusToken());
			await gates.add(name);
			const added = { name, paused: false, dockerAccess: options.dockerAccess };
			await this.#saveRepos(loop, [...this.#repos, added]).catch(
				async (error: unknown) => {
					await gates.remove(name).catch(() => undefined);
					throw error;
				},
			);
			return added;
		});
	}

	/**
	 * Removes `repo`: stops its runners that have not taken a job, removes
	 * its gate with its registration, and takes it off the repo list. Jobs
	 * that run go on to their end. When the gate cannot be removed or the
	 * repo list cannot be saved, the repo stays, with its gate, so the
	 * removal can be tried again.
	 */
	removeRepo(name: RepoName): Promise<void> {
		return this.#change(async (loop) => {
			const removed = this.#served(name);
			const others = this.#repos.filter((repo) => repo !== removed);
			try {
				await loop.removeRepo(removed.name);
				await this.#adapters.repos.save({ repos: others });
			} catch (error) {
				await loop.setRepos(this.#repos);
				throw error;
			}
			this.#repos = others;
			this.#adapters.github.forget(removed.name);
		});
	}

	/**
	 * Pauses `repo`, or Backyard as a whole when no repo is given: their
	 * gates go offline and no job of theirs starts. A repo's pause is kept
	 * in the repo list; Backyard's lasts until it is resumed or quits.
	 */
	pause(repo?: RepoName): Promise<void> {
		return this.#setPaused(repo, true);
	}

	/** Resumes `repo`, or Backyard as a whole, after `pause`. */
	resume(repo?: RepoName): Promise<void> {
		return this.#setPaused(repo, false);
	}

	/**
	 * Turns Docker access of `repo` on or off, and keeps it in the repo list.
	 * Its jobs that start from then on get their own Docker, or none: its
	 * runners that have not taken a job stop, as they started with the old
	 * access. A job that runs keeps what it started with.
	 */
	setDockerAccess(repo: RepoName, dockerAccess: boolean): Promise<void> {
		return this.#changeRepo(repo, { dockerAccess });
	}

	/**
	 * Cancels the workflow run `runId` of `repo` on GitHub, every job of it:
	 * GitHub cancels only whole runs. A job of it that runs on the Mac ends,
	 * and its container with it, as the runner gets the cancel.
	 */
	cancelRun(repo: RepoName, runId: number): Promise<void> {
		return this.#change(() =>
			this.#adapters.github.cancelRun(this.#served(repo).name, runId),
		);
	}

	/**
	 * Clears the cache volume of a repo Backyard serves, so its next job
	 * starts with an empty one. Refused while a job of the repo runs, as its
	 * container uses the cache: removing it under a job would break the job.
	 */
	clearCache(repo: RepoName): Promise<void> {
		return this.#change(async () => {
			const { name } = this.#served(repo);
			await this.#adapters.engine.clearCache(name).catch((error: unknown) => {
				if (error instanceof ContainerEngineError && error.status === 409) {
					throw new CoreError(
						"cache-in-use",
						`A job of ${name} uses its cache: clear it once the job is done`,
					);
				}
				throw error;
			});
		});
	}

	/**
	 * Has macOS open Backyard when I log in, or not. Core keeps nothing of it,
	 * so it may change while core starts too.
	 */
	setStartAtLogin(on: boolean): void {
		this.#adapters.loginItem.turn(on);
	}

	/**
	 * Keeps a GitHub token, encrypted: the app's own, or the value it sets
	 * as `RUNNER_STATUS_TOKEN`. A new `RUNNER_STATUS_TOKEN` goes into every
	 * repo Backyard serves at once; answers the repos where that failed, so
	 * the window and the CLI can name them, and keeps why in the repo list
	 * until it is set there. Never answers a token.
	 */
	setToken(name: TokenName, token: string): Promise<SetTokenResult> {
		return this.#change(async (loop) => {
			await this.#adapters.tokens.set(name, token);
			if (name !== "runnerStatus") return { failedRepos: [] };
			const repos: Repo[] = [];
			for (const repo of this.#repos) {
				repos.push(await this.#setRunnerStatusToken(repo, token));
			}
			await this.#saveRepos(loop, repos);
			return {
				failedRepos: repos.flatMap(({ name: repo, runnerStatusTokenError }) =>
					runnerStatusTokenError === undefined
						? []
						: [{ repo, message: runnerStatusTokenError }],
				),
			};
		});
	}

	/**
	 * Applies `change` to the settings, keeps the settings not named, saves
	 * them and works with them from now on. Answers the new settings.
	 */
	changeSettings(change: SettingsChange): Promise<Settings> {
		return this.#change(async (loop) => {
			const result = changeSettings(this.#settings, change);
			if (!result.ok) throw new CoreError("invalid-settings", result.message);
			await this.#adapters.settings.save(result.settings);
			this.#settings = result.settings;
			await loop.setSettings(result.settings);
			return result.settings;
		});
	}

	/**
	 * Asks the app to quit, as its Quit menu item, the Dock, `Cmd+Q` and
	 * SIGTERM do: the app then calls `stop`. Works in any state of core.
	 */
	quit(): void {
		this.#adapters.quitApp();
	}

	/** Calls `listener` with every event. Answers a function that stops the calls. */
	onEvent(listener: (event: CoreEvent) => void): () => void {
		this.#listeners.add(listener);
		return () => this.#listeners.delete(listener);
	}

	async #start(): Promise<void> {
		const { gates, settings, repos } = this.#adapters;
		const loaded = await this.#load(settings);
		this.#settings = loaded;
		const { repos: served } = await this.#load(repos);
		this.#repos = served;
		for (const step of [
			() => gates.stopLeftovers(),
			() => gates.install(RUNNER_VERSION),
		]) {
			if (this.#stopping) return;
			await step();
		}
		if (this.#stopping) return;
		const loop = new JobLoop(
			this.#adapters,
			{ settings: loaded, repos: served },
			(event) => this.#emit(event),
		);
		this.#loop = loop;
		this.#rounds = this.#runRounds(loop);
	}

	/** Runs a round, sleeps as long as GitHub allows, and again, until `stop`. */
	async #runRounds(loop: JobLoop): Promise<void> {
		const { github, clock } = this.#adapters;
		while (!this.#stopping) {
			await loop.round().catch((error: unknown) =>
				this.#emit({
					type: "error",
					message: `A round of the job loop failed: ${messageOf(error)}`,
				}),
			);
			await this.#checkRunner();
			const delay = nextRoundDelay({
				intervalMs: this.#settings.github.pollSeconds * 1000,
				rateLimit: github.rateLimit(),
				retryAt: loop.retryAt,
				now: clock.now(),
			});
			await clock.sleep(delay, this.#wake.signal);
		}
	}

	/**
	 * Asks GitHub for the runner's releases every `RUNNER_CHECK_MS`, an hour
	 * after a failed check, while Backyard serves a repo: the gates need a
	 * newer runner within 30 days of its release (see "Updating the runner"
	 * in docs/job-flow.md). A failed check keeps what the last one found.
	 * Starts no call once `stop` was called, nor while the API budget is
	 * spent: the round waits for its reset then.
	 */
	async #checkRunner(): Promise<void> {
		const { github, clock } = this.#adapters;
		const now = clock.now().getTime();
		if (this.#stopping || this.#repos.length === 0) return;
		if (now < this.#runnerCheckAt || github.rateLimit()?.remaining === 0)
			return;
		try {
			const releases = await github.runnerReleases();
			this.#runnerUpdate = runnerUpdate(RUNNER_VERSION, releases);
			this.#runnerCheckAt = now + RUNNER_CHECK_MS;
		} catch (error) {
			this.#runnerCheckAt = now + RUNNER_RETRY_MS;
			this.#emit({
				type: "error",
				message: `Could not check for a newer runner: ${messageOf(error)}`,
			});
		}
	}

	#setPaused(name: RepoName | undefined, paused: boolean): Promise<void> {
		if (name !== undefined) return this.#changeRepo(name, { paused });
		return this.#change((loop) => loop.setPaused(paused));
	}

	/** Makes `change` to the repo Backyard serves by that name, and keeps it in the repo list. */
	#changeRepo(
		name: RepoName,
		change: Partial<Omit<Repo, "name">>,
	): Promise<void> {
		return this.#change((loop) => {
			const changed = this.#served(name);
			const repos = this.#repos.map((repo) =>
				repo === changed ? { ...repo, ...change } : repo,
			);
			return this.#saveRepos(loop, repos);
		});
	}

	/** Sets `repo`'s `RUNNER_STATUS_TOKEN` secret; answers the repo with why that failed, or without an earlier failure. */
	async #setRunnerStatusToken(repo: Repo, token: string): Promise<Repo> {
		const { runnerStatusTokenError: _earlier, ...rest } = repo;
		try {
			await this.#adapters.github.setRunnerStatusToken(repo.name, token);
			return rest;
		} catch (error) {
			return { ...rest, runnerStatusTokenError: messageOf(error) };
		}
	}

	async #runnerStatusToken(): Promise<string> {
		const token = await this.#adapters.tokens.get("runnerStatus");
		if (token !== undefined) return token;
		throw new CoreError(
			"no-runner-status-token",
			"Give Backyard the RUNNER_STATUS_TOKEN value first: it sets it as a secret in every repo it serves",
		);
	}

	/**
	 * The repo Backyard serves by that name, in any case; a `CoreError` when
	 * it serves none.
	 */
	#served(name: RepoName): Repo {
		const served = this.#repos.find((repo) => sameRepo(repo.name, name));
		if (served) return served;
		throw new CoreError("unknown-repo", `Backyard does not serve ${name}`);
	}

	/** Keeps `repos` in the repo list, then serves them. */
	async #saveRepos(loop: JobLoop, repos: Repo[]): Promise<void> {
		await this.#adapters.repos.save({ repos });
		this.#repos = repos;
		await loop.setRepos(repos);
	}

	/**
	 * Runs `change` once the one before it has ended, so two changes never
	 * overlap.
	 */
	#change<Result>(change: (loop: JobLoop) => Promise<Result>): Promise<Result> {
		const done = this.#changes.then(() => change(this.#runningLoop()));
		this.#changes = done.catch(() => undefined);
		return done;
	}

	/** The job loop, while core runs; otherwise a `CoreError` says why not. */
	#runningLoop(): JobLoop {
		const state = this.#state;
		if (state.name === "running") return this.#loop as JobLoop;
		throw new CoreError("not-running", notRunningMessage(state));
	}

	/** The stored value, after reporting a file that could not be read. */
	async #load<Value>(store: Store<Value>): Promise<Value> {
		const { value, backup } = await store.load();
		if (backup !== undefined) this.#emit({ type: "unreadable-file", backup });
		return value;
	}

	#emit(event: CoreEvent): void {
		for (const listener of this.#listeners) listener(event);
	}
}

/** Whether two names are of the same repo: GitHub ignores their case. */
function sameRepo(a: RepoName, b: RepoName): boolean {
	return a.toLowerCase() === b.toLowerCase();
}

function notRunningMessage(state: CoreState): string {
	switch (state.name) {
		case "failed":
			return `Backyard could not start: ${state.message}`;
		case "stopping":
			return "Backyard is quitting";
		default:
			return "Backyard is still starting";
	}
}
