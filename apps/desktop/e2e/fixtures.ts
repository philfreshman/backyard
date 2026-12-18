// What every window test uses: Playwright's `test` with core behind the
// window. Core runs here, in the tests' own process: the real core on
// in-memory adapters, which the page reaches through a binding in place of
// Electron's IPC (see browser.ts).
import type {
	CallRequest,
	CoreEvent,
	ErrorCode,
	JobList,
	ReadEvent,
	ReadResult,
	Status,
} from "@backyard/core";
import { MemoryCore, type MemoryCoreSetup } from "@backyard/core/testing";
import { test as base, expect, type Page } from "@playwright/test";
import { FakeApi } from "../src/renderer/src/fake-api.ts";

export { expect } from "@playwright/test";

/** A finished job, as `list-history` answers it. */
export type Finished = ReadResult<"list-history">["entries"][number];

/** Core's state as a test opens the window on it. */
export interface CoreState extends MemoryCoreSetup {
	/** Every finished job the history holds, newest first. */
	history?: Finished[];
	/** The log of each job so far, by its container's name, as core copies it. */
	logs?: Record<string, string>;
	/** What `list-jobs` answers, in place of the job loop. */
	jobs?: JobList;
	/** The load `status` answers, in place of the job loop's. */
	load?: Status["load"];
	/** Changes the fakes before core starts, such as the runner releases GitHub lists. */
	before?: (backyard: MemoryCore) => void;
}

/** What the page calls to reach core, and calls with core's events. */
declare global {
	interface Window {
		/** Sends a message to core, in the tests' process. */
		backyardCall(request: unknown): Promise<unknown>;
		/** Core's event lines, as main sends them on the event channel. */
		backyardEvent(line: unknown): void;
	}
}

/**
 * Core behind the window, as a test sets it up. The window's messages
 * reach the real core, whose answers and events are read with core's
 * message schemas, as the preload reads them. The test changes the outside
 * world core sees through `backyard`'s fakes; core's job loop is the
 * exception: a test still scripts the jobs it lists and the events it
 * sends about them.
 */
class CoreFixture {
	#api: FakeApi | undefined;

	constructor(private readonly page: Page) {}

	/** The real core behind the window, on fakes, once `open` started it. */
	get backyard(): MemoryCore {
		return this.#opened().core;
	}

	/**
	 * Starts core in `state`, running with Docker ready, and opens the
	 * window at `path`, such as `/history`.
	 */
	async open(path = "/", state: CoreState = {}): Promise<void> {
		const backyard = new MemoryCore(state);
		for (const entry of (state.history ?? []).toReversed()) {
			this.#add(backyard, entry);
		}
		for (const [container, log] of Object.entries(state.logs ?? {})) {
			backyard.jobLogs.written.set(container, log);
		}
		state.before?.(backyard);
		await backyard.start();
		const api = new FakeApi(backyard);
		api.jobs = state.jobs;
		api.load = state.load;
		this.#api = api;
		await this.page.exposeBinding("backyardCall", (_source, request) =>
			api.call(request as CallRequest),
		);
		api.onEvent((event) => this.#send(event));
		await this.page.goto(`/#${path}`);
	}

	/** The job loop lists `jobs` from now on. */
	setJobs(jobs: JobList): void {
		this.#opened().jobs = jobs;
	}

	/** The history holds `entry`, the newest finished job, from now on. */
	addHistory(entry: Finished): void {
		this.#add(this.backyard, entry);
	}

	/** Core has copied `log` of the job in `container` so far. */
	writeLog(container: string, log: string): void {
		this.backyard.jobLogs.written.set(container, log);
	}

	/** Core answers, or is out of reach and every call fails. */
	setAnswering(answering: boolean): void {
		this.#opened().answering = answering;
	}

	/** The messages of type `type` the window has sent core, oldest first. */
	sent<T extends CallRequest["type"]>(
		type: T,
	): Extract<CallRequest, { type: T }>[] {
		return this.#opened().calls.filter(
			(call): call is Extract<CallRequest, { type: T }> => call.type === type,
		);
	}

	/** Core answers the next message of type `type` with the error `code`. */
	failNext(type: CallRequest["type"], code: ErrorCode, message: string): void {
		this.#opened().failNext(type, code, message);
	}

	/** Core sends `event` to the window, as its job loop would. */
	emit(event: CoreEvent): void {
		this.#opened().emit(event);
	}

	#opened(): FakeApi {
		if (!this.#api) throw new Error("Open the window with core.open first");
		return this.#api;
	}

	/** Adds `entry` to the history, which numbers it itself. */
	#add(backyard: MemoryCore, { id: _id, ...entry }: Finished): void {
		backyard.history.add(entry);
	}

	/** Sends `event` to the window, as main sends core's events. */
	#send(event: ReadEvent): void {
		this.page
			.evaluate((line) => window.backyardEvent(line), { event })
			.catch((error: unknown) => {
				// The test has ended, and the page with it.
				if (!this.page.isClosed()) throw error;
			});
	}
}

/**
 * Playwright's `test`, with `core`: core behind the window. A test fails
 * when the window logs an error or throws one, so a script, style or font
 * the app's Content Security Policy refuses fails it too: the browser logs
 * each refusal as an error, and the page may still look right.
 */
export const test = base.extend<{ core: CoreFixture }>({
	page: async ({ page }, use) => {
		const errors: string[] = [];
		page.on("pageerror", (error) => errors.push(error.message));
		page.on("console", (message) => {
			if (message.type() === "error") errors.push(message.text());
		});
		await use(page);
		expect(errors, "errors in the window").toEqual([]);
	},
	core: async ({ page }, use) => {
		await use(new CoreFixture(page));
	},
});
