import {
	answerSchema,
	type CallRequest,
	type CoreEvent,
	type ErrorCode,
	eventLineSchema,
	type JobList,
	type ReadAnswer,
	type ReadEvent,
	type Status,
} from "@backyard/core";
import type { MemoryCore } from "@backyard/core/testing";
import type { BackyardApi } from "../../shared/api.ts";

type ErrorAnswer = Extract<ReadAnswer<"status">, { ok: false }>;

/**
 * Stands in for the preload's API in the window's tests, on a real core in
 * memory: sends each message to `core` and reads its answers and events
 * with the messages' schemas, as the preload does. On top, a test can make
 * core stop answering (`answering`) or script an error answer
 * (`failNext`). Until the tests drive core's job loop, a test scripts the
 * jobs it lists (`jobs`, `load`) and sends the events it would send about
 * them (`emit`).
 */
export class FakeApi implements BackyardApi {
	/** The messages the window sent, in order. */
	readonly calls: CallRequest[] = [];
	/** When false, every call fails, as when core is out of reach. */
	answering = true;
	/** What `list-jobs` answers in place of the job loop, once a test sets it. Its dates may be ISO text, as JSON makes them. */
	jobs: JobList | undefined;
	/** The load `status` answers in place of the job loop's, once a test sets it. */
	load: Status["load"] | undefined;
	readonly #listeners = new Set<(event: ReadEvent) => void>();
	readonly #openListeners = new Set<(path: string) => void>();
	/** The error answers a test scripted, for the next message of each type. */
	readonly #failures = new Map<CallRequest["type"], ErrorAnswer>();

	constructor(readonly core: MemoryCore) {
		core.onEvent((event) => this.emit(event));
	}

	async call<Request extends CallRequest>(
		request: Request,
	): Promise<ReadAnswer<Request["type"]>> {
		this.calls.push(request);
		if (!this.answering) throw new Error("Core did not answer");
		// Read with the messages' schemas, as the preload reads core's answers.
		const answer = answerSchema(request.type).parse(
			await this.#answer(request),
		);
		return answer as ReadAnswer<Request["type"]>;
	}

	/** Answers the next message of type `type` with the error `code`, once. */
	failNext(type: CallRequest["type"], code: ErrorCode, message: string): void {
		this.#failures.set(type, { ok: false, error: { code, message } });
	}

	/** Core's answer to `request`, unless a test scripted it. */
	async #answer(request: CallRequest): Promise<unknown> {
		const failure = this.#failures.get(request.type);
		if (failure) {
			this.#failures.delete(request.type);
			return failure;
		}
		if (request.type === "list-jobs" && this.jobs) {
			return { ok: true, result: this.jobs };
		}
		const answer = await this.core.answer(request);
		if (request.type !== "status" || !answer.ok || !this.load) return answer;
		return {
			...answer,
			result: { ...(answer.result as Status), load: this.load },
		};
	}

	onEvent(listener: (event: ReadEvent) => void): () => void {
		this.#listeners.add(listener);
		return () => this.#listeners.delete(listener);
	}

	/** Core sends `event`, read with the messages' schemas as the preload reads it. */
	emit(event: CoreEvent): void {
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
