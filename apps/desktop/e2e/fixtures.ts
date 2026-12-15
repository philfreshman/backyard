// What every window test uses: Playwright's `test` with the fake core.
import type { CallRequest, ErrorCode, ReadEvent } from "@backyard/core";
import { test as base, expect, type Page } from "@playwright/test";
import type { CoreState } from "../src/renderer/src/fake-api.ts";

export { expect } from "@playwright/test";

/**
 * The fake core behind the window, as a test scripts it. It answers the
 * window's messages from the state the test sets, and sends the events the
 * test pushes, both read with core's message schemas as the preload reads
 * them. Like core, it sends no event when its state changes: push the event
 * core would send, or the window sees the change only when it asks again.
 */
class FakeCore {
	constructor(private readonly page: Page) {}

	/**
	 * Opens the window at `path`, such as `/history`, on a core in `state`:
	 * running, Docker ready and no repo, with the changes `state` makes.
	 */
	async open(path = "/", state: CoreState = {}): Promise<void> {
		await this.page.addInitScript((initial) => {
			window.fakeCoreState = initial;
		}, state);
		await this.page.goto(`/#${path}`);
	}

	/** Changes core's status as `state` says, keeping the rest, and takes its jobs. */
	async set(state: CoreState): Promise<void> {
		await this.page.evaluate((changes) => window.fakeCore.set(changes), state);
	}

	/** The messages of type `type` the window has sent core, oldest first. */
	async sent<T extends CallRequest["type"]>(
		type: T,
	): Promise<Extract<CallRequest, { type: T }>[]> {
		const calls = await this.page.evaluate(() => window.fakeCore.calls);
		return calls.filter(
			(call): call is Extract<CallRequest, { type: T }> => call.type === type,
		);
	}

	/** Core answers the next message of type `type` with the error `code`. */
	async failNext(
		type: CallRequest["type"],
		code: ErrorCode,
		message: string,
	): Promise<void> {
		await this.page.evaluate(
			([failed, error, why]) => window.fakeCore.failNext(failed, error, why),
			[type, code, message] as const,
		);
	}

	/** Core sends `event` to the window. */
	async emit(event: ReadEvent): Promise<void> {
		await this.page.evaluate((sent) => window.fakeCore.emit(sent), event);
	}
}

/**
 * Playwright's `test`, with `core`: the fake core behind the window. A test
 * fails when the window logs an error or throws one, so a script, style or
 * font the app's Content Security Policy refuses fails it too: the browser
 * logs each refusal as an error, and the page may still look right.
 */
export const test = base.extend<{ core: FakeCore }>({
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
		await use(new FakeCore(page));
	},
});
