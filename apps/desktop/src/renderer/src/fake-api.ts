import {
	answerSchema,
	type CallRequest,
	eventLineSchema,
	type JobList,
	type ReadAnswer,
	type ReadEvent,
	type Status,
} from "@backyard/core";
import type { BackyardApi } from "../../shared/api.ts";

/**
 * Stands in for the preload's API, and core behind it, in the window's
 * tests: answers `status` and `list-jobs` from the state a test gives it.
 */
export class FakeApi implements BackyardApi {
	/** The messages the window sent, in order. */
	readonly calls: CallRequest[] = [];
	readonly #listeners = new Set<(event: ReadEvent) => void>();
	/** When false, every call fails, as when core is out of reach. */
	answering = true;
	/** What `list-jobs` answers. Its dates may be ISO text, as JSON makes them. */
	jobs: JobList = { running: [], waiting: [] };

	constructor(public status: Status) {}

	async call<Request extends CallRequest>(
		request: Request,
	): Promise<ReadAnswer<Request["type"]>> {
		this.calls.push(request);
		if (!this.answering) throw new Error("Core did not answer");
		// Read with the messages' schemas, as the preload reads core's answers.
		const answer = answerSchema(request.type).parse({
			ok: true,
			result: this.#result(request.type),
		});
		return answer as ReadAnswer<Request["type"]>;
	}

	#result(type: CallRequest["type"]): Status | JobList {
		if (type === "status") return this.status;
		if (type === "list-jobs") return this.jobs;
		throw new Error(`The fake answers only status and list-jobs, not ${type}`);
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
