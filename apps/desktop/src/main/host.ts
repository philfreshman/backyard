import type { CoreEvent } from "@backyard/core";

/** What the host uses of Electron's `app`, so tests can stand in for it. */
export interface HostApp {
	requestSingleInstanceLock(): boolean;
	whenReady(): Promise<unknown>;
	on(
		event: "before-quit",
		listener: (event: { preventDefault(): void }) => void,
	): unknown;
	quit(): void;
}

/** What the host uses of core. */
export interface HostedCore {
	start(): Promise<void>;
	stop(): Promise<void>;
	onEvent(listener: (event: CoreEvent) => void): () => void;
}

export interface HostOptions {
	app: HostApp;
	/** Builds core. Called once the app is ready: `safeStorage` works only then. */
	openCore: () => HostedCore;
	/** Sets up the menu with "Quit", once the app is ready. */
	showMenu: () => void;
	/** Where the host hears SIGINT and SIGTERM: `process`. */
	signals: {
		on(signal: "SIGINT" | "SIGTERM", listener: () => void): unknown;
	};
	/** Writes a line to the console. */
	log: (line: string) => void;
}

/**
 * Runs Backyard's core in the Electron app, without a window: starts it once
 * the app is ready, and stops it before the app quits.
 */
export async function runHost(options: HostOptions): Promise<void> {
	const { app } = options;
	if (!app.requestSingleInstanceLock()) {
		options.log("Backyard is already running.");
		app.quit();
		return;
	}
	// Ctrl+C in `bun run app:dev`, or `kill`: quit as the menu would.
	for (const signal of ["SIGINT", "SIGTERM"] as const) {
		options.signals.on(signal, () => app.quit());
	}
	await app.whenReady();
	options.showMenu();
	// The app stays up without core: its gates are offline, so every job
	// goes to GitHub, and it can still be quit normally.
	await startCore(options).catch((error: unknown) =>
		options.log(`Backyard could not start: ${messageOf(error)}`),
	);
}

async function startCore(options: HostOptions): Promise<void> {
	const { app, log } = options;
	const core = options.openCore();
	core.onEvent((event) => log(describe(event)));
	stopBeforeQuit(app, core, log);
	await core.start();
	log("Backyard is running.");
}

/**
 * How long quitting waits for core to stop. Longer than the 10 s a gate gets
 * to end after SIGTERM; the watchdogs stop the gates that are still running
 * once the app has ended.
 */
const QUIT_TIME_LIMIT_MS = 30_000;

/**
 * Holds the app back when it is asked to quit, until core has stopped and
 * taken the gates offline, or for at most `QUIT_TIME_LIMIT_MS`, then quits it.
 */
function stopBeforeQuit(
	app: HostApp,
	core: HostedCore,
	log: HostOptions["log"],
): void {
	let stopped = false;
	let stopping: Promise<void> | undefined;
	app.on("before-quit", (event) => {
		if (stopped) return;
		event.preventDefault();
		stopping ??= stopWithin(core, QUIT_TIME_LIMIT_MS).then((outcome) => {
			log(outcome);
			stopped = true;
			app.quit();
		});
	});
}

/** Stops core, and answers how that went, after `limitMs` at the latest. */
async function stopWithin(core: HostedCore, limitMs: number): Promise<string> {
	let timer: ReturnType<typeof setTimeout> | undefined;
	const timeUp = new Promise<string>((resolve) => {
		timer = setTimeout(
			() =>
				resolve(
					`Backyard did not stop within ${limitMs / 1000} s and quits anyway; the gates' watchdogs stop them`,
				),
			limitMs,
		);
	});
	const stopped = core.stop().then(
		() => "Backyard has stopped.",
		(error: unknown) => `Backyard could not stop cleanly: ${messageOf(error)}`,
	);
	try {
		return await Promise.race([stopped, timeUp]);
	} finally {
		clearTimeout(timer);
	}
}

/** One line for the console about `event`. */
function describe(event: CoreEvent): string {
	switch (event.type) {
		case "gate": {
			const state = event.message
				? `${event.state}, ${event.message}`
				: event.state;
			return `Gate of ${event.repo}: ${state}`;
		}
		case "unreadable-file":
			return `A stored file could not be read and was moved to ${event.backup}; using the defaults`;
		case "docker":
			return event.ready
				? "Docker is ready for jobs"
				: "Docker is not ready for jobs: every gate is offline";
		case "container-started":
			return `Container ${event.name} started for ${event.repo}`;
		case "job-finished":
			return describeJob(event.entry);
		case "error":
			return `Error: ${event.message}`;
	}
}

/** One line about a finished job, from its history row. */
function describeJob(entry: JobEntry): string {
	const job = `Job "${entry.job}" of ${entry.repo}`;
	if (entry.place === "github") {
		return `${job}: ${entry.result}, sent to GitHub (${entry.githubReason})`;
	}
	return `${job}: ${entry.result} on the Mac in ${seconds(entry.durationMs)}, after ${seconds(entry.waitedMs)} of waiting`;
}

function seconds(ms: number): string {
	return `${Math.round(ms / 1000)} s`;
}

type JobEntry = Extract<CoreEvent, { type: "job-finished" }>["entry"];

function messageOf(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}
