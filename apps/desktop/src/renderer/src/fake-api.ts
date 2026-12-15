import {
	answerSchema,
	type CallRequest,
	eventLineSchema,
	type JobList,
	type ReadAnswer,
	type ReadResult,
	type ReadEvent,
	type Status,
} from "@backyard/core";
import type { BackyardApi } from "../../shared/api.ts";

type Finished = ReadResult<"list-history">["entries"][number];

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
 * the state a test gives it, and takes `cancel-run`, which changes nothing.
 */
export class FakeApi implements BackyardApi {
	/** The messages the window sent, in order. */
	readonly calls: CallRequest[] = [];
	readonly #listeners = new Set<(event: ReadEvent) => void>();
	/** When false, every call fails, as when core is out of reach. */
	answering = true;
	/** What `list-jobs` answers. Its dates may be ISO text, as JSON makes them. */
	jobs: JobList = { running: [], waiting: [] };
	/** The finished jobs `list-history` answers from, newest first. */
	history: Finished[] = [];
	/** What `job-log` reads, by container. */
	logs: Record<string, string> = {};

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
		const answer = answerSchema(request.type).parse({
			ok: true,
			result: this.#result(request),
		});
		return answer as ReadAnswer<Request["type"]>;
	}

	#result(request: CallRequest): unknown {
		switch (request.type) {
			case "status":
				return this.status;
			case "list-jobs":
				return this.jobs;
			case "list-history": {
				const matching = this.history.filter(
					(entry) =>
						(!request.repo || entry.repo === request.repo) &&
						(!request.result || entry.result === request.result) &&
						(!request.place || entry.place === request.place) &&
						(!request.container ||
							entry.logPath?.endsWith(`/${request.container}.log`)),
				);
				return {
					entries: matching.slice(
						request.offset,
						request.offset + request.limit,
					),
					total: matching.length,
					repos: [...new Set(this.history.map(({ repo }) => repo))].toSorted(),
				};
			}
			case "job-log":
				return this.#readLog(request.container, request.from);
			case "cancel-run":
				return null;
			default:
				throw new Error(`The fake does not answer ${request.type} yet`);
		}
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
}

/** Core's status with `changes` made: running, Docker ready, no repo. */
export function statusWith(changes: Partial<Status> = {}): Status {
	return {
		state: "running",
		paused: false,
		dockerReady: true,
		load: { running: 0, waiting: 0 },
		settings: {
			capacity: { maxParallelJobs: 3, whenFull: "offline", maxTotalJobs: 6 },
			github: { pollSeconds: 2 },
			logs: {
				keepDays: 30,
				maxCopyMegabytes: 100,
				maxJobFolderMegabytes: 1024,
			},
		},
		repos: [],
		...changes,
	};
}
