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

/** The control socket while it serves: `serveControlSocket` from core. */
export interface ControlServer {
	close(): Promise<void>;
}

export interface HostOptions<Hosted extends HostedCore = HostedCore> {
	app: HostApp;
	/** Builds core. Called once the app is ready: `safeStorage` works only then. */
	openCore: () => Hosted;
	/** Serves core's messages to the CLI on the control socket. */
	serveControl: (core: Hosted) => Promise<ControlServer>;
	/** Sets up the menu with "Quit", once the app is ready. */
	showMenu: () => void;
	/** Opens the window on core, and keeps it at hand (see `keepWindow`). */
	showWindow: (core: Hosted) => void;
	/** Where the host hears SIGINT and SIGTERM: `process`. */
	signals: {
		on(signal: "SIGINT" | "SIGTERM", listener: () => void): unknown;
	};
	/** Writes a line to the console. */
	log: (line: string) => void;
}

/**
 * Runs Backyard's core in the Electron app: starts it once the app is
 * ready, with its window, and stops it before the app quits.
 */
export async function runHost<Hosted extends HostedCore>(
	options: HostOptions<Hosted>,
): Promise<void> {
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

/**
 * Serves the control socket, then starts core: the CLI can then tell
 * whether core is still starting, or why it could not start. A quit that
 * comes while the socket starts is held back until it is closed again, and
 * core does not start.
 */
async function startCore<Hosted extends HostedCore>(
	options: HostOptions<Hosted>,
): Promise<void> {
	const { app, log } = options;
	const core = options.openCore();
	core.onEvent((event) => log(describe(event)));
	// Before core starts, which can take a while: the window shows it starting.
	options.showWindow(core);
	const control = options.serveControl(core).catch((error: unknown) => {
		// The app works without it: only the CLI cannot reach it.
		log(
			`The control socket could not start, so the CLI cannot reach Backyard: ${messageOf(error)}`,
		);
		return undefined;
	});
	let quitting = false;
	stopBeforeQuit(
		app,
		async () => {
			quitting = true;
			await stopAll(core, await control);
		},
		log,
	);
	await control;
	if (quitting) return;
	await core.start();
	log("Backyard is running.");
}

/** Closes the control socket, so no change comes in while core stops, then stops core. */
async function stopAll(
	core: HostedCore,
	control: ControlServer | undefined,
): Promise<void> {
	await control?.close();
	await core.stop();
}

/**
 * How long quitting waits for core to stop. Longer than the 10 s a gate gets
 * to end after SIGTERM; the watchdogs stop the gates that are still running
 * once the app has ended.
 */
const QUIT_TIME_LIMIT_MS = 30_000;

/**
 * Holds the app back when it is asked to quit, until `stop` has stopped
 * core and taken the gates offline, or for at most `QUIT_TIME_LIMIT_MS`,
 * then quits it. It quits on the next turn: a quit asked for while Electron
 * still handles the quit it held back is lost, which happens when core
 * stops at once.
 */
function stopBeforeQuit(
	app: HostApp,
	stop: () => Promise<void>,
	log: HostOptions["log"],
): void {
	let stopped = false;
	let stopping: Promise<void> | undefined;
	app.on("before-quit", (event) => {
		if (stopped) return;
		event.preventDefault();
		stopping ??= stopWithin(stop, QUIT_TIME_LIMIT_MS).then((outcome) => {
			log(outcome);
			stopped = true;
			setImmediate(() => app.quit());
		});
	});
}

/** Runs `stop`, and answers how that went, after `limitMs` at the latest. */
async function stopWithin(
	stop: () => Promise<void>,
	limitMs: number,
): Promise<string> {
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
	const stopped = stop().then(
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
