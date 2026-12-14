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

type HistoryPage = ReadResult<"list-history">;

/** Core's state as a test sets it: changes to its status, its jobs and its history. */
export interface CoreState {
	status?: Partial<Status>;
	jobs?: JobList;
	/** The finished jobs, newest first, and how many there are. */
	history?: HistoryPage;
}

/**
 * Stands in for the preload's API, and core behind it, in the window's
 * tests: answers `status`, `list-jobs` and `list-history` from the state a
 * test gives it.
 */
export class FakeApi implements BackyardApi {
	/** The messages the window sent, in order. */
	readonly calls: CallRequest[] = [];
	readonly #listeners = new Set<(event: ReadEvent) => void>();
	/** When false, every call fails, as when core is out of reach. */
	answering = true;
	/** What `list-jobs` answers. Its dates may be ISO text, as JSON makes them. */
	jobs: JobList = { running: [], waiting: [] };
	/** What `list-history` answers, up to the limit asked for. */
	history: HistoryPage = { entries: [], total: 0 };

	constructor(public status: Status) {}

	/**
	 * Changes the status as `state` says, keeping the rest, and takes its
	 * jobs and its history. Throws, and changes nothing, when one does not
	 * fit core's messages, so the test fails where it set them.
	 */
	set(state: CoreState): void {
		const status = { ...this.status, ...state.status };
		const jobs = state.jobs ?? this.jobs;
		const history = state.history ?? this.history;
		answerSchema("status").parse({ ok: true, result: status });
		answerSchema("list-jobs").parse({ ok: true, result: jobs });
		answerSchema("list-history").parse({ ok: true, result: history });
		this.status = status;
		this.jobs = jobs;
		this.history = history;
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
			case "list-history":
				return {
					entries: this.history.entries.slice(0, request.limit),
					total: this.history.total,
				};
			default:
				throw new Error(`The fake does not answer ${request.type} yet`);
		}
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
