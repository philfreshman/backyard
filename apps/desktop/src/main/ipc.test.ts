import type { CoreEvent } from "@backyard/core";
import { describe, expect, test } from "vite-plus/test";
import { createBackyardApi } from "../preload/api.ts";
import {
	type CallEvent,
	forwardEvents,
	openScreen,
	serveCalls,
} from "./ipc.ts";

const PAGE = "file:///Applications/Backyard.app/out/renderer/index.html";

type Handler = (event: CallEvent, ...args: unknown[]) => unknown;
type Listener = (event: unknown, ...args: unknown[]) => void;

/**
 * Stands in for Electron's IPC between main and one window: `ipcMain`,
 * the preload's `ipcRenderer` and the window's `webContents` in one. Values
 * are copied on the way, as Electron does.
 */
class FakeIpc {
	/** The frame the window's calls come from. */
	frame: CallEvent["senderFrame"] = { url: `${PAGE}#/history`, parent: null };
	readonly #handlers = new Map<string, Handler>();
	readonly #listeners = new Map<string, Set<Listener>>();
	#destroyed = () => {};

	handle(channel: string, handler: Handler): void {
		this.#handlers.set(channel, handler);
	}

	async invoke(channel: string, ...args: unknown[]): Promise<unknown> {
		const handler = this.#handlers.get(channel);
		if (!handler) throw new Error(`No handler for ${channel}`);
		return structuredClone(
			await handler({ senderFrame: this.frame }, ...structuredClone(args)),
		);
	}

	on(channel: string, listener: Listener): void {
		const listeners = this.#listeners.get(channel) ?? new Set();
		listeners.add(listener);
		this.#listeners.set(channel, listeners);
	}

	/** Answers itself, as Electron's `ipcRenderer` does. */
	removeListener(channel: string, listener: Listener): this {
		this.#listeners.get(channel)?.delete(listener);
		return this;
	}

	send(channel: string, ...args: unknown[]): void {
		for (const listener of this.#listeners.get(channel) ?? []) {
			listener({}, ...structuredClone(args));
		}
	}

	once(_event: "destroyed", listener: () => void): void {
		this.#destroyed = listener;
	}

	/** The window closed. */
	destroy(): void {
		this.#destroyed();
	}
}

/** Stands in for core's events. */
class FakeCore {
	readonly listeners = new Set<(event: CoreEvent) => void>();

	onEvent(listener: (event: CoreEvent) => void): () => void {
		this.listeners.add(listener);
		return () => this.listeners.delete(listener);
	}

	emit(event: CoreEvent): void {
		for (const listener of this.listeners) listener(event);
	}
}

const waitingJob = {
	id: 7,
	repo: "me/app",
	queuedAt: new Date("2026-12-11T10:00:00Z"),
	name: "test",
	runId: 70,
	workflowName: "CI",
	headBranch: "main",
	event: "push",
	headRepository: "me/app",
	runUrl: "https://github.com/me/app/actions/runs/70",
};

/** Main serves the window's calls with `answer`; answers the window's API. */
function bridge(answer: (input: unknown) => Promise<unknown>) {
	const ipc = new FakeIpc();
	const inputs: unknown[] = [];
	serveCalls(ipc, {
		page: PAGE,
		answer: async (input) => {
			inputs.push(input);
			return answer(input);
		},
	});
	return { ipc, inputs, api: createBackyardApi(ipc) };
}

describe("the window's calls", () => {
	test("reach core and come back typed, dates as Date", async () => {
		const { api, inputs } = bridge(async () => ({
			ok: true,
			result: { running: [], waiting: [waitingJob] },
		}));

		const answer = await api.call({ type: "list-jobs" });

		expect(inputs).toEqual([{ type: "list-jobs" }]);
		expect(answer).toEqual({
			ok: true,
			result: { running: [], waiting: [waitingJob] },
		});
	});

	test("an error answer comes back as it is", async () => {
		const { api } = bridge(async () => ({
			ok: false,
			error: { code: "unknown-repo", message: "No repo me/other" },
		}));

		expect(await api.call({ type: "pause", repo: "me/other" })).toEqual({
			ok: false,
			error: { code: "unknown-repo", message: "No repo me/other" },
		});
	});

	test("an answer that does not fit the messages is refused", async () => {
		const { api } = bridge(async () => ({ ok: true, result: "running" }));

		await expect(api.call({ type: "status" })).rejects.toThrow(
			"Core's answer to status does not fit the window",
		);
	});

	test("a call from a page other than Backyard's never reaches core", async () => {
		const { api, ipc, inputs } = bridge(async () => ({
			ok: true,
			result: null,
		}));
		ipc.frame = { url: "https://example.com/", parent: null };

		await expect(api.call({ type: "pause" })).rejects.toThrow();
		expect(inputs).toEqual([]);
	});

	test("a call from a frame inside the page never reaches core", async () => {
		const { api, ipc, inputs } = bridge(async () => ({
			ok: true,
			result: null,
		}));
		ipc.frame = { url: PAGE, parent: {} };

		await expect(api.call({ type: "pause" })).rejects.toThrow();
		expect(inputs).toEqual([]);
	});
});

describe("core's events", () => {
	const online: CoreEvent = { type: "gate", repo: "me/app", state: "online" };

	test("reach the window until it stops listening", () => {
		const { api, ipc } = bridge(async () => undefined);
		const core = new FakeCore();
		forwardEvents(core, ipc);
		const received: unknown[] = [];
		const stop = api.onEvent((event) => received.push(event));

		core.emit(online);
		stop();
		core.emit({ type: "docker", ready: false });

		expect(received).toEqual([online]);
	});

	test("an event that does not fit the messages is left out", () => {
		const { api, ipc } = bridge(async () => undefined);
		const core = new FakeCore();
		forwardEvents(core, ipc);
		const received: unknown[] = [];
		api.onEvent((event) => received.push(event));

		core.emit({ type: "gate", repo: "me/app", state: "exploded" } as never);
		core.emit(online);

		expect(received).toEqual([online]);
	});

	test("the function that stops them hands the page nothing of Electron's IPC", () => {
		const { api } = bridge(async () => undefined);

		const stop = api.onEvent(() => undefined);

		expect(stop()).toBeUndefined();
	});

	test("stop going to a window once it is closed", () => {
		const { ipc } = bridge(async () => undefined);
		const core = new FakeCore();
		forwardEvents(core, ipc);

		ipc.destroy();

		expect(core.listeners.size).toBe(0);
	});
});

describe("opening a screen", () => {
	test("reaches the window until it stops listening", () => {
		const { api, ipc } = bridge(async () => undefined);
		const opened: string[] = [];
		const stop = api.onOpen((path) => opened.push(path));

		openScreen(ipc, "/jobs/backyard-job-1");
		stop();
		openScreen(ipc, "/history");

		expect(opened).toEqual(["/jobs/backyard-job-1"]);
	});

	test("anything but a screen's path is left out", () => {
		const { api, ipc } = bridge(async () => undefined);
		const opened: unknown[] = [];
		api.onOpen((path) => opened.push(path));

		ipc.send("backyard:open", "https://example.com/");
		ipc.send("backyard:open", { path: "/" });
		openScreen(ipc, "/");

		expect(opened).toEqual(["/"]);
	});
});
