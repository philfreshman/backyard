import {
	answerSchema,
	type CallRequest,
	changeSettings,
	type ErrorCode,
	eventLineSchema,
	type JobList,
	parseRequest,
	type ReadAnswer,
	type ReadResult,
	type ReadEvent,
	type Status,
} from "@backyard/core";
import type { BackyardApi } from "../../shared/api.ts";

type Finished = ReadResult<"list-history">["entries"][number];

type ErrorAnswer = Extract<ReadAnswer<"status">, { ok: false }>;

type Request<Type extends CallRequest["type"]> = Extract<
	CallRequest,
	{ type: Type }
>;

/** How the fake answers a message of each type it takes. */
type Answers = {
	[Type in CallRequest["type"]]?: (request: Request<Type>) => unknown;
};

type Repo = Status["repos"][number];

/** A change the fake core refuses, as core does, with core's code. */
class Refusal extends Error {
	constructor(
		readonly code: ErrorCode,
		message: string,
	) {
		super(message);
	}
}

/** Core's state as a test sets it: changes to its status, its jobs, its history and its logs. */
export interface CoreState {
	status?: Partial<Status>;
	jobs?: JobList;
	/** Every finished job the history holds, newest first. */
	history?: Finished[];
	/** The log of each job so far, by its container's name, as core copies it. */
	logs?: Record<string, string>;
}

/** The most bytes one `job-log` answers, as in core. */
const MAX_LOG_READ_BYTES = 1024 * 1024;
const NEWLINE = 0x0a;

/**
 * Stands in for the preload's API, and core behind it, in the window's
 * tests: answers `status`, `list-jobs`, `list-history` and `job-log` from
 * the state a test gives it, adds, removes, pauses and resumes repos and
 * changes their Docker access as core does, changes the settings with
 * core's own rule, takes a token and keeps nothing of it, turns start at
 * login on and off, clears a repo's cache unless a job of the repo runs,
 * and takes `cancel-run`, which changes nothing.
 * It reads each message with core's parser, so a message core would refuse
 * gets core's error answer, and a test can script an error answer.
 */
export class FakeApi implements BackyardApi {
	/** The messages the window sent, in order. */
	readonly calls: CallRequest[] = [];
	readonly #listeners = new Set<(event: ReadEvent) => void>();
	readonly #openListeners = new Set<(path: string) => void>();
	/** When false, every call fails, as when core is out of reach. */
	answering = true;
	/** What `list-jobs` answers. Its dates may be ISO text, as JSON makes them. */
	jobs: JobList = { running: [], waiting: [] };
	/** The finished jobs `list-history` answers from, newest first. */
	history: Finished[] = [];
	/** What `job-log` reads, by container. */
	logs: Record<string, string> = {};
	/** The error answers a test scripted, for the next message of each type. */
	readonly #failures = new Map<CallRequest["type"], ErrorAnswer>();

	constructor(public status: Status) {}

	/**
	 * Changes the status as `state` says, keeping the rest, and takes its
	 * jobs, its history and the logs it names. Throws, and changes nothing,
	 * when one does not fit core's messages, so the test fails where it set
	 * them.
	 */
	set(state: CoreState): void {
		const status = { ...this.status, ...state.status };
		const jobs = state.jobs ?? this.jobs;
		const history = state.history ?? this.history;
		answerSchema("status").parse({ ok: true, result: status });
		answerSchema("list-jobs").parse({ ok: true, result: jobs });
		answerSchema("list-history").parse({
			ok: true,
			result: { entries: history, total: history.length, repos: [] },
		});
		this.status = status;
		this.jobs = jobs;
		this.history = history;
		this.logs = { ...this.logs, ...state.logs };
	}

	async call<Request extends CallRequest>(
		request: Request,
	): Promise<ReadAnswer<Request["type"]>> {
		this.calls.push(request);
		if (!this.answering) throw new Error("Core did not answer");
		// Read with the messages' schemas, as the preload reads core's answers.
		const answer = answerSchema(request.type).parse(this.#answer(request));
		return answer as ReadAnswer<Request["type"]>;
	}

	/** Answers the next message of type `type` with the error `code`, once. */
	failNext(type: CallRequest["type"], code: ErrorCode, message: string): void {
		this.#failures.set(type, { ok: false, error: { code, message } });
	}

	/** Core's answer to `input`: an error when core would refuse it. */
	#answer(input: CallRequest): unknown {
		const parsed = parseRequest(input);
		if (!parsed.ok) return parsed;
		const { request } = parsed;
		if (request.type === "subscribe") {
			throw new Error("The window gets core's events without subscribe");
		}
		const failure = this.#failures.get(request.type);
		if (failure) {
			this.#failures.delete(request.type);
			return failure;
		}
		try {
			return { ok: true, result: this.#result(request) };
		} catch (error) {
			if (!(error instanceof Refusal)) throw error;
			return { ok: false, error: { code: error.code, message: error.message } };
		}
	}

	/** What the fake answers to each message it takes. */
	readonly #answers: Answers = {
		status: () => this.status,
		"list-jobs": () => this.jobs,
		"list-history": (request) => this.#listHistory(request),
		"job-log": ({ container, from }) => this.#readLog(container, from),
		"add-repo": ({ repo, dockerAccess }) => this.#addRepo(repo, dockerAccess),
		"remove-repo": ({ repo }) => this.#removeRepo(repo),
		pause: ({ repo }) => this.#setPaused(repo, true),
		resume: ({ repo }) => this.#setPaused(repo, false),
		"set-docker-access": ({ repo, dockerAccess }) => {
			this.#changeRepo(repo, { dockerAccess });
			return null;
		},
		"cancel-run": () => null,
		"clear-cache": ({ repo }) => this.#clearCache(repo),
		"set-settings": ({ settings }) => this.#changeSettings(settings),
		"set-start-at-login": ({ startAtLogin }) => {
			this.status = { ...this.status, startAtLogin };
			return null;
		},
		"set-token": ({ name }) => this.#setToken(name),
	};

	#result(request: CallRequest): unknown {
		const answer = this.#answers[request.type] as
			| ((request: CallRequest) => unknown)
			| undefined;
		if (!answer) {
			throw new Error(`The fake does not answer ${request.type} yet`);
		}
		return answer(request);
	}

	/** A page of the finished jobs that match, as core filters and pages them. */
	#listHistory(request: Request<"list-history">) {
		const matching = this.history.filter(
			(entry) =>
				(!request.repo || entry.repo === request.repo) &&
				(!request.result || entry.result === request.result) &&
				(!request.place || entry.place === request.place) &&
				(!request.container ||
					entry.logPath?.endsWith(`/${request.container}.log`)),
		);
		return {
			entries: matching.slice(request.offset, request.offset + request.limit),
			total: matching.length,
			repos: [...new Set(this.history.map(({ repo }) => repo))].toSorted(),
		};
	}

	/**
	 * Adds a repo, its gate starting, as core does once it has set its secret
	 * and registered its gate; refuses one it serves already, in any case.
	 */
	#addRepo(name: string, dockerAccess: boolean) {
		if (this.#find(name)) {
			throw new Refusal("repo-exists", `Backyard serves ${name} already`);
		}
		const added = { name, paused: false, dockerAccess };
		this.#setRepos([...this.status.repos, { ...added, gate: "starting" }]);
		return added;
	}

	/** Removes the repo the fake serves by that name, as core does. */
	#removeRepo(name: string): null {
		const removed = this.#served(name);
		this.#setRepos(this.status.repos.filter((repo) => repo !== removed));
		return null;
	}

	/**
	 * Takes a token and keeps nothing of it. A new `RUNNER_STATUS_TOKEN` value
	 * goes into every repo, as core sets it there when GitHub takes it.
	 */
	#setToken(name: Request<"set-token">["name"]) {
		if (name === "runnerStatus") {
			this.#setRepos(
				this.status.repos.map(
					({ runnerStatusTokenError: _set, ...repo }) => repo,
				),
			);
		}
		return { failedRepos: [] };
	}

	/**
	 * Changes the settings with core's own rule, and refuses, as core does,
	 * settings that do not fit together.
	 */
	#changeSettings(change: Request<"set-settings">["settings"]) {
		const result = changeSettings(this.status.settings, change);
		if (!result.ok) throw new Refusal("invalid-settings", result.message);
		this.status = { ...this.status, settings: result.settings };
		return result.settings;
	}

	/** Pauses or resumes one repo, or Backyard as a whole without one, as core does. */
	#setPaused(repo: string | undefined, paused: boolean): null {
		if (repo === undefined) this.status = { ...this.status, paused };
		else this.#changeRepo(repo, { paused });
		return null;
	}

	/** Refuses, as core does, while a job container of the repo runs. */
	#clearCache(name: string): null {
		const { name: repo } = this.#served(name);
		const inUse = this.jobs.running.some(
			(job) => job.repo.toLowerCase() === repo.toLowerCase(),
		);
		if (inUse) {
			throw new Refusal(
				"cache-in-use",
				`A job of ${repo} uses its cache: clear it once the job is done`,
			);
		}
		return null;
	}

	/** Makes `change` to the repo the fake serves by that name, in any case, as core does. */
	#changeRepo(name: string, change: Partial<Repo>): void {
		const changed = this.#served(name);
		this.#setRepos(
			this.status.repos.map((repo) =>
				repo === changed ? { ...repo, ...change } : repo,
			),
		);
	}

	#setRepos(repos: Repo[]): void {
		this.status = { ...this.status, repos };
	}

	/** The repo the fake serves by that name, in any case; refused, as core does, when there is none. */
	#served(name: string): Repo {
		const served = this.#find(name);
		if (served) return served;
		throw new Refusal("unknown-repo", `Backyard does not serve ${name}`);
	}

	#find(name: string): Repo | undefined {
		return this.status.repos.find(
			(repo) => repo.name.toLowerCase() === name.toLowerCase(),
		);
	}

	/** The whole lines of a container's log from byte `from` on, as core reads them. */
	#readLog(container: string, from: number) {
		const bytes = new TextEncoder()
			.encode(this.logs[container] ?? "")
			.subarray(from, from + MAX_LOG_READ_BYTES);
		const end = bytes.lastIndexOf(NEWLINE) + 1;
		// Keeps a byte order mark, as core does.
		const text = new TextDecoder("utf-8", { ignoreBOM: true });
		const lines = text.decode(bytes.subarray(0, end)).split("\n");
		return { lines: lines.slice(0, -1), next: from + end };
	}

	onEvent(listener: (event: ReadEvent) => void): () => void {
		this.#listeners.add(listener);
		return () => this.#listeners.delete(listener);
	}

	/** Core sends `event`, read with the messages' schemas as the preload reads it. */
	emit(event: ReadEvent): void {
		const line = eventLineSchema.parse({ event });
		for (const listener of this.#listeners) listener(line.event);
	}

	onOpen(listener: (path: string) => void): () => void {
		this.#openListeners.add(listener);
		return () => this.#openListeners.delete(listener);
	}

	/** Main asks the window to show the screen of `path`, as the menu bar icon does. */
	open(path: string): void {
		for (const listener of this.#openListeners) listener(path);
	}
}

/** Core's status with `changes` made: running, Docker ready, no repo. */
export function statusWith(changes: Partial<Status> = {}): Status {
	return {
		state: "running",
		paused: false,
		dockerReady: true,
		images: {
			job: "ghcr.io/philfreshman/backyard-runner:2.338.2-5",
			dind: "ghcr.io/philfreshman/backyard-dind-rootless:29.10.1-1",
		},
		load: { running: 0, waiting: 0 },
		settings: {
			capacity: { maxParallelJobs: 3, whenFull: "offline", maxTotalJobs: 6 },
			app: {
				keepAwake: true,
				drainOnQuit: true,
				menuBarIcon: false,
				menuBarShows: "running",
			},
			github: { pollSeconds: 2 },
			logs: {
				keepDays: 30,
				maxCopyMegabytes: 100,
				maxJobFolderMegabytes: 1024,
			},
		},
		startAtLogin: false,
		repos: [],
		runnerUpdate: null,
		...changes,
	};
}
