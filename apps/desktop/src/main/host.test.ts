import type { CoreEvent } from "@backyard/core";
import { afterEach, describe, expect, test, vi } from "vite-plus/test";
import { type HostApp, type HostedCore, runHost } from "./host.ts";

/**
 * Stands in for Electron's `app`. Like Electron, it loses a quit asked for
 * while a quit it held back is still being handled: Electron marks that quit
 * cancelled only once its `before-quit` listeners and the promises they
 * settle at once have run, which cancels the new quit too.
 */
class FakeApp implements HostApp {
	quits = 0;
	lostQuits = 0;
	#holding = false;
	#beforeQuit: Array<(event: { preventDefault(): void }) => void> = [];

	constructor(readonly firstInstance = true) {}

	requestSingleInstanceLock(): boolean {
		return this.firstInstance;
	}

	async whenReady(): Promise<void> {}

	on(
		_event: "before-quit",
		listener: (event: { preventDefault(): void }) => void,
	): void {
		this.#beforeQuit.push(listener);
	}

	quit(): void {
		if (this.#holding) this.lostQuits += 1;
		else this.quits += 1;
	}

	/** Asks the app to quit, as the Quit menu item does. Answers whether it was held back. */
	beforeQuit(): boolean {
		let prevented = false;
		const event = { preventDefault: () => (prevented = true) };
		for (const listener of this.#beforeQuit) listener(event);
		if (prevented) {
			this.#holding = true;
			setImmediate(() => (this.#holding = false));
		}
		return prevented;
	}
}

/** Stands in for core: records its calls, and its `stop` ends when the test says so. */
class FakeCore implements HostedCore {
	readonly calls: string[] = [];
	readonly #listeners = new Set<(event: CoreEvent) => void>();
	#stopped = () => {};
	#failStopping = (_error: Error) => {};

	/** Makes `start` fail with this error. */
	startError: Error | undefined;

	/** Makes `stop` end at once, as it does with no repo. */
	stopsAtOnce = false;

	async start(): Promise<void> {
		this.calls.push("start");
		if (this.startError) throw this.startError;
	}

	stop(): Promise<void> {
		this.calls.push("stop");
		if (this.stopsAtOnce) return Promise.resolve();
		return new Promise((resolve, reject) => {
			this.#stopped = resolve;
			this.#failStopping = reject;
		});
	}

	/** Lets the pending `stop` end. */
	finishStopping(): void {
		this.#stopped();
	}

	/** Makes the pending `stop` fail. */
	failStopping(error: Error): void {
		this.#failStopping(error);
	}

	onEvent(listener: (event: CoreEvent) => void): () => void {
		this.#listeners.add(listener);
		return () => this.#listeners.delete(listener);
	}

	emit(event: CoreEvent): void {
		for (const listener of this.#listeners) listener(event);
	}
}

/**
 * Waits until every promise that can settle now has settled, and the work
 * they put off to the next turn has run.
 */
async function settled(): Promise<void> {
	for (let turn = 0; turn < 2; turn += 1) {
		await new Promise((resolve) => setImmediate(resolve));
	}
}

async function host(
	app = new FakeApp(),
	core = new FakeCore(),
	openCore: () => FakeCore = () => core,
	serveError?: Error,
) {
	const lines: string[] = [];
	const signals = new Map<string, () => void>();
	/** Each window opened, with the calls its core had had by then. */
	const windows: Array<{ core: FakeCore; callsBefore: string[] }> = [];
	await runHost({
		app,
		openCore,
		serveControl: async (served) => {
			served.calls.push("serve");
			if (serveError) throw serveError;
			return {
				close: async () => {
					served.calls.push("close");
				},
			};
		},
		showMenu: () => lines.push("menu"),
		showWindow: (shown) =>
			windows.push({ core: shown, callsBefore: [...shown.calls] }),
		signals: { on: (signal, listener) => signals.set(signal, listener) },
		log: (line) => lines.push(line),
	});
	return { app, core, lines, signals, windows };
}

afterEach(() => {
	vi.useRealTimers();
});

describe("runHost", () => {
	test("serves the control socket, starts core once the app is ready, with the menu, and says so", async () => {
		const { core, lines } = await host();

		expect(core.calls).toEqual(["serve", "start"]);
		expect(lines).toEqual(["menu", "Backyard is running."]);
	});

	test("opens the window on core before core starts, so it shows core starting", async () => {
		const { core, windows } = await host();

		expect(windows).toEqual([{ core, callsBefore: [] }]);
	});

	test("a second start quits without starting core or opening a window", async () => {
		const { app, core, lines, windows } = await host(new FakeApp(false));

		expect(app.quits).toBe(1);
		expect(core.calls).toEqual([]);
		expect(windows).toEqual([]);
		expect(lines).toEqual(["Backyard is already running."]);
	});

	test("quitting holds the app back until core has stopped, then quits", async () => {
		const { app, core, lines } = await host();

		expect(app.beforeQuit()).toBe(true);
		await settled();
		expect(core.calls).toEqual(["serve", "start", "close", "stop"]);
		expect(app.quits).toBe(0);

		core.finishStopping();
		await settled();

		expect(lines.at(-1)).toBe("Backyard has stopped.");
		expect(app.quits).toBe(1);
		expect(app.beforeQuit()).toBe(false);
	});

	test("quits when core stops at once, after Electron has handled the quit it held back", async () => {
		const core = new FakeCore();
		core.stopsAtOnce = true;
		const { app } = await host(new FakeApp(), core);

		app.beforeQuit();
		await settled();

		expect(app.lostQuits).toBe(0);
		expect(app.quits).toBe(1);
	});

	test("quits even when core fails to stop, and says why", async () => {
		const { app, core, lines } = await host();
		app.beforeQuit();
		await settled();

		core.failStopping(new Error("Docker did not answer"));
		await settled();

		expect(app.quits).toBe(1);
		expect(lines).toContain(
			"Backyard could not stop cleanly: Docker did not answer",
		);
	});

	test("quits after 30 s even when core has not stopped by then, and says so", async () => {
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
		const { app, lines } = await host();
		app.beforeQuit();

		vi.advanceTimersByTime(29_999);
		await settled();
		expect(app.quits).toBe(0);

		vi.advanceTimersByTime(1);
		await settled();
		expect(app.quits).toBe(1);
		expect(lines.at(-1)).toBe(
			"Backyard did not stop within 30 s and quits anyway; the gates' watchdogs stop them",
		);
	});

	test("logs core's events to the console", async () => {
		const { core, lines } = await host();

		core.emit({ type: "gate", repo: "me/app", state: "online" });
		core.emit({
			type: "gate",
			repo: "me/app",
			state: "error",
			message: "Runner.Listener exited with code 1",
		});
		core.emit({ type: "unreadable-file", backup: "/data/repos-broken-1.json" });
		core.emit({
			type: "error",
			message: "The gate of me/site could not start",
		});

		expect(lines.slice(2)).toEqual([
			"Gate of me/app: online",
			"Gate of me/app: error, Runner.Listener exited with code 1",
			"A stored file could not be read and was moved to /data/repos-broken-1.json; using the defaults",
			"Error: The gate of me/site could not start",
		]);
	});

	test("logs Docker, the containers and the finished jobs to the console", async () => {
		const { core, lines } = await host();
		const entry = {
			id: 1,
			repo: "me/app",
			workflow: "CI",
			job: "test",
			branch: "main",
			jobId: 7,
			runUrl: "https://github.com/me/app/actions/runs/7",
			finishedAt: new Date("2026-12-01T10:01:05Z"),
			waitedMs: 5_400,
			durationMs: 60_000,
		};

		core.emit({ type: "docker", ready: false });
		core.emit({ type: "docker", ready: true });
		core.emit({
			type: "container-started",
			name: "backyard-0a1b2c3d",
			repo: "me/app",
		});
		core.emit({
			type: "job-finished",
			entry: { ...entry, place: "mac", result: "passed" },
		});
		core.emit({
			type: "job-finished",
			entry: {
				...entry,
				place: "github",
				githubReason: "fork-pr",
				result: "cancelled",
			},
		});

		expect(lines.slice(2)).toEqual([
			"Docker is not ready for jobs: every gate is offline",
			"Docker is ready for jobs",
			"Container backyard-0a1b2c3d started for me/app",
			'Job "test" of me/app: passed on the Mac in 60 s, after 5 s of waiting',
			'Job "test" of me/app: cancelled, sent to GitHub (fork-pr)',
		]);
	});

	test("keeps running when core cannot start, and says why", async () => {
		const core = new FakeCore();
		core.startError = new Error("GitHub could not be reached");

		const { app, lines } = await host(new FakeApp(), core);

		expect(lines).toContain(
			"Backyard could not start: GitHub could not be reached",
		);
		expect(app.quits).toBe(0);
	});

	test("keeps running when core cannot be built, says why, and quits at once when asked", async () => {
		const { app, lines } = await host(new FakeApp(), new FakeCore(), () => {
			throw new Error("history.sqlite is from a newer Backyard");
		});

		expect(lines).toContain(
			"Backyard could not start: history.sqlite is from a newer Backyard",
		);
		expect(app.beforeQuit()).toBe(false);
	});

	test("a quit while the control socket starts is held back, closes the socket once it serves, and starts no core", async () => {
		const app = new FakeApp();
		const core = new FakeCore();
		let serve = (_server: { close(): Promise<void> }) => {};
		const running = runHost({
			app,
			openCore: () => core,
			serveControl: () => {
				core.calls.push("serve");
				return new Promise((resolve) => (serve = resolve));
			},
			showMenu: () => undefined,
			showWindow: () => undefined,
			signals: { on: () => undefined },
			log: () => undefined,
		});
		await settled();

		expect(app.beforeQuit()).toBe(true);
		serve({ close: async () => void core.calls.push("close") });
		await running;
		await settled();

		expect(core.calls).toEqual(["serve", "close", "stop"]);
		core.finishStopping();
		await settled();
		expect(app.quits).toBe(1);
	});

	test("keeps running core when the control socket cannot start, and says why", async () => {
		const { app, core, lines } = await host(
			new FakeApp(),
			new FakeCore(),
			undefined,
			new Error("Another Backyard answers on /data/backyard.sock"),
		);

		expect(core.calls).toEqual(["serve", "start"]);
		expect(lines).toEqual([
			"menu",
			"The control socket could not start, so the CLI cannot reach Backyard: Another Backyard answers on /data/backyard.sock",
			"Backyard is running.",
		]);

		app.beforeQuit();
		await settled();
		expect(core.calls).toEqual(["serve", "start", "stop"]);
	});

	test.each(["SIGINT", "SIGTERM"])(
		"%s asks the app to quit, so core stops first",
		async (signal) => {
			const { app, signals } = await host();

			signals.get(signal)?.();

			expect(app.quits).toBe(1);
		},
	);
});
