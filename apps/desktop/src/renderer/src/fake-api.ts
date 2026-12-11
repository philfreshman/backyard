import type {
	CallRequest,
	ReadAnswer,
	ReadEvent,
	Status,
} from "@backyard/core";
import type { BackyardApi } from "../../shared/api.ts";

/** Stands in for the preload's API in the window's tests: answers `status` with `status`. */
export class FakeApi implements BackyardApi {
	/** The messages the window sent, in order. */
	readonly calls: CallRequest[] = [];
	readonly #listeners = new Set<(event: ReadEvent) => void>();
	/** When false, every call fails, as when core is out of reach. */
	answering = true;

	constructor(public status: Status) {}

	async call<Request extends CallRequest>(
		request: Request,
	): Promise<ReadAnswer<Request["type"]>> {
		this.calls.push(request);
		if (!this.answering) throw new Error("Core did not answer");
		if (request.type !== "status") {
			throw new Error(`The fake answers only status, not ${request.type}`);
		}
		return { ok: true, result: this.status } as ReadAnswer<Request["type"]>;
	}

	onEvent(listener: (event: ReadEvent) => void): () => void {
		this.#listeners.add(listener);
		return () => this.#listeners.delete(listener);
	}

	/** Core sends `event`. */
	emit(event: ReadEvent): void {
		for (const listener of this.#listeners) listener(event);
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
