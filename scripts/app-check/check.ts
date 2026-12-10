import { existsSync, lstatSync, readFileSync } from "node:fs";
import { AppRun } from "./app.ts";
import { type Control, type ControlMessage, socketControl } from "./control.ts";
import {
	type DataFolder,
	makeDataFolder,
	removeDataFolder,
	reuseDataFolder,
} from "./data-folder.ts";
import { nodePathFor } from "./node-version.ts";
import { CheckFailed, waitFor } from "./wait.ts";

export interface CheckOptions {
	/** The repo's root, where `bun run app:dev` runs. */
	repoRoot: string;
	/** A data folder an earlier run kept, instead of a fresh one. */
	reuse?: string;
	/** Keeps the data folder this run makes. */
	keep: boolean;
	/** Ctrl+C: stops the step in flight, then cleans up. */
	signal: AbortSignal;
	print: (line: string) => void;
}

/** The time limits of the waits, in ms. */
const LIMITS = {
	/** electron-vite bundles the main process first, and may download Electron. */
	socket: 120_000,
	/** A fresh data folder makes core download the runner first. */
	coreStart: 180_000,
	/** The app holds a quit back for up to 30 s while core stops. */
	quit: 45_000,
	/** The console line follows the state core answers within moments. */
	logLine: 5_000,
};

/**
 * Runs the app on a scratch data folder, talks to it over its control
 * socket, quits it with SIGTERM and checks that it left nothing behind.
 * Throws `CheckFailed` naming the step that failed, and `Interrupted` on
 * Ctrl+C; either way the app is ended and the folder removed.
 */
export async function checkApp(options: CheckOptions): Promise<void> {
	const run = new Run(options, chooseFolder(options));
	const checkFailure = await failureOf(run.check());
	const cleanUpFailure = await failureOf(run.cleanUp());
	const failure = firstFailure(checkFailure, cleanUpFailure, options.print);
	if (!failure) return;
	// After the cleanup, so it shows how the app quit too.
	run.printLogTail();
	throw failure.error;
}

type Failure = { error: unknown } | undefined;

/**
 * The failure to report: the check's, which a failing cleanup must not
 * hide, else the cleanup's.
 */
function firstFailure(
	check: Failure,
	cleanUp: Failure,
	print: CheckOptions["print"],
): Failure {
	if (check && cleanUp) {
		print(`Cleaning up failed too: ${messageOf(cleanUp.error)}`);
	}
	return check ?? cleanUp;
}

/** A fresh data folder, or the kept one the options name. */
function chooseFolder(options: CheckOptions): DataFolder {
	const folder = options.reuse
		? reuseDataFolder(options.reuse)
		: makeDataFolder();
	const age = folder.made ? "new" : "kept from an earlier run";
	options.print(`Data folder: ${folder.path} (${age})`);
	return folder;
}

/** What `step` threw, if it threw. */
async function failureOf(step: Promise<void>): Promise<Failure> {
	try {
		await step;
		return undefined;
	} catch (error) {
		return { error };
	}
}

/** The steps of one check, and what they started. */
class Run {
	readonly #options: CheckOptions;
	readonly #folder: DataFolder;
	readonly #logPath: string;
	readonly #control: Control;
	#app: AppRun | undefined;
	#started = performance.now();

	constructor(options: CheckOptions, folder: DataFolder) {
		this.#options = options;
		this.#folder = folder;
		this.#logPath = `${folder.path}.log`;
		this.#control = socketControl(folder.socket);
		options.print(`App log: ${this.#logPath}`);
	}

	async check(): Promise<void> {
		await this.#start();
		await this.#talk();
		this.#checkModes();
		await this.#quit();
	}

	/** Ends what is still running and removes the folder, on every path. */
	async cleanUp(): Promise<void> {
		try {
			await this.#endApp();
		} finally {
			this.#putAwayFolder();
		}
	}

	/** Quits the app if it still runs, and ends what it left behind. */
	async #endApp(): Promise<void> {
		const app = this.#app;
		if (!app) return;
		if (app.exit === undefined) {
			this.#print(`Quitting the app (at most ${LIMITS.quit / 1000} s)`);
			await app.quit(LIMITS.quit).then(
				() => this.#print(`The app has quit; bun run app:dev ${app.exit}`),
				(error: unknown) =>
					this.#print(`The app did not quit: ${messageOf(error)}`),
			);
		}
		for (const info of await app.endLeftovers()) {
			this.#print(`Ended a leftover process: ${info.pid} ${info.command}`);
		}
	}

	#putAwayFolder(): void {
		if (this.#folder.made && !this.#options.keep) {
			removeDataFolder(this.#folder);
			return;
		}
		this.#print(
			`Kept the data folder. Run again on it: bun run app:check --data-folder ${this.#folder.path}`,
		);
	}

	/** The end of the app's log, which tells why a step failed. */
	printLogTail(): void {
		// Before the app starts, the log is an earlier run's.
		if (!this.#app) return;
		const lines = readFileSync(this.#logPath, "utf8").trimEnd().split("\n");
		this.#print("Last lines of the app log:");
		for (const line of lines.slice(-20)) this.#print(`  | ${line}`);
	}

	/** The `PATH` for the app, with the Node of `.nvmrc` first. */
	#nodePath(): string {
		const node = nodePathFor(this.#options.repoRoot, process.env);
		if (node.switchedTo)
			this.#print(`Runs the app on Node from ${node.switchedTo}`);
		return node.PATH;
	}

	async #start(): Promise<void> {
		if (await this.#control.ask({ type: "status" })) {
			throw new CheckFailed(
				`A Backyard already answers on ${this.#folder.socket}; quit it first`,
			);
		}
		this.#app = AppRun.start({
			repoRoot: this.#options.repoRoot,
			dataFolder: this.#folder.path,
			logPath: this.#logPath,
			path: this.#nodePath(),
		});
		await this.#waitFor("the control socket to answer", LIMITS.socket, () =>
			this.#control.ask({ type: "status" }),
		);
		this.#pass("The control socket answers");
		const app = await this.#app.findApp();
		if (!app) throw new CheckFailed("Found no Electron process of the app");
		this.#pass(`The app runs as process ${app.pid}`);
		await this.#waitForCore();
		await this.#waitFor(
			'the log line "Backyard is running."',
			LIMITS.logLine,
			() => this.#logged("Backyard is running."),
		);
		this.#pass('Logged "Backyard is running."');
	}

	async #waitForCore(): Promise<void> {
		this.#print(
			"Waiting for core to start (a new data folder downloads the runner first)",
		);
		const status = await this.#waitFor(
			"core to start",
			LIMITS.coreStart,
			async () => {
				const result = (await this.#ask({ type: "status" })) as StatusResult;
				return result.state === "starting" ? undefined : result;
			},
		);
		if (status.state !== "running") {
			throw new CheckFailed(
				`Core is ${status.state}${status.error ? `: ${status.error}` : ""}`,
			);
		}
		this.#pass("Core is running");
	}

	/** Sends the messages a check may send: none changes a stored file. */
	async #talk(): Promise<void> {
		this.#printAnswer("status", await this.#ask({ type: "status" }));
		this.#printAnswer("list-jobs", await this.#ask({ type: "list-jobs" }));
		// Pausing Backyard as a whole is kept in memory only.
		await this.#ask({ type: "pause" });
		await this.#expectPaused(true);
		await this.#ask({ type: "resume" });
		await this.#expectPaused(false);
		this.#pass("pause and resume change what status answers");
	}

	async #expectPaused(paused: boolean): Promise<void> {
		const status = (await this.#ask({ type: "status" })) as StatusResult;
		if (status.paused !== paused) {
			throw new CheckFailed(`status answers paused: ${status.paused}`);
		}
	}

	/** Only my user may reach the socket (see "Security" in docs/overview.md). */
	#checkModes(): void {
		expectMode(this.#folder.socket, "socket", 0o600);
		expectMode(this.#folder.path, "folder", 0o700);
		this.#pass("The socket is mode 0600, in a folder of mode 0700");
	}

	async #quit(): Promise<void> {
		const app = this.#app as AppRun;
		await app.quit(LIMITS.quit);
		this.#pass(`The app quit on SIGTERM; bun run app:dev ${app.exit}`);
		if (existsSync(this.#folder.socket)) {
			throw new CheckFailed(
				`The app left its socket behind: ${this.#folder.socket}`,
			);
		}
		this.#pass("The socket file is gone");
		if (!this.#logged("Backyard has stopped.")) {
			throw new CheckFailed('The app did not log "Backyard has stopped."');
		}
		this.#pass('Logged "Backyard has stopped."');
		const leftovers = await app.endLeftovers();
		if (leftovers.length > 0) {
			const list = leftovers.map((info) => `${info.pid} ${info.command}`);
			throw new CheckFailed(
				`The app left processes behind, now ended:\n  ${list.join("\n  ")}`,
			);
		}
		this.#pass("No process of the app is left");
	}

	/** Sends `message`, and answers its result when the app says ok. */
	async #ask(message: ControlMessage): Promise<unknown> {
		const answer = await this.#control.ask(message);
		if (!answer) throw new CheckFailed(`No app answered ${message.type}`);
		if (!answer.ok) {
			throw new CheckFailed(
				`${message.type} was answered ${answer.error.code}: ${answer.error.message}`,
			);
		}
		return answer.result;
	}

	#waitFor<T>(
		what: string,
		limitMs: number,
		attempt: () => Promise<T | undefined> | T | undefined,
	): Promise<T> {
		const app = this.#app;
		return waitFor(attempt, {
			what,
			limitMs,
			gaveUp: () => (app?.exit ? `bun run app:dev ${app.exit}` : undefined),
			signal: this.#options.signal,
		});
	}

	#logged(line: string): true | undefined {
		const log = readFileSync(this.#logPath, "utf8");
		return log.split("\n").includes(line) ? true : undefined;
	}

	#printAnswer(type: string, result: unknown): void {
		this.#pass(`${type} answers:`);
		const json = JSON.stringify(result, null, 2);
		for (const line of json.split("\n")) this.#print(`    ${line}`);
	}

	#pass(step: string): void {
		const seconds = ((performance.now() - this.#started) / 1000).toFixed(1);
		this.#print(`ok  ${step} (${seconds} s)`);
	}

	#print(line: string): void {
		this.#options.print(line);
	}
}

/** What the check reads of `status`'s answer. */
interface StatusResult {
	state: "starting" | "running" | "failed" | "stopping";
	error?: string;
	paused: boolean;
}

function expectMode(path: string, kind: string, mode: number): void {
	const stats = lstatSync(path);
	const actual = stats.mode & 0o777;
	const isKind = kind === "socket" ? stats.isSocket() : stats.isDirectory();
	if (!isKind || actual !== mode) {
		throw new CheckFailed(
			`${path} should be a ${kind} of mode ${mode.toString(8)}, and is mode ${actual.toString(8)}`,
		);
	}
}

export function messageOf(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}
