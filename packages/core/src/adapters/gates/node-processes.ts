import { type SpawnOptions, spawn } from "node:child_process";
import { constants } from "node:os";
import { createInterface } from "node:readline";
import type {
	CommandResult,
	Processes,
	RunOptions,
	WatchedOptions,
	WatchedProcess,
} from "./processes.ts";
import { WATCHDOG } from "./watchdog.ts";

export interface NodeProcessesOptions {
	/**
	 * The Node that runs the watchdogs. Default: the app's own executable,
	 * which in Electron runs as plain Node with `ELECTRON_RUN_AS_NODE=1`.
	 */
	node?: string;
	/**
	 * How long a program gets to end after SIGTERM before its watchdog sends
	 * SIGKILL. Default 10 s: a gate that stops cleanly ends in about a second.
	 */
	stopGraceMs?: number;
}

/** What `spawn` gets to start a program under its watchdog. */
export interface WatchdogSpawn {
	command: string;
	args: string[];
	options: SpawnOptions;
}

/** How long `run` lets a program take before it kills it. */
const RUN_TIMEOUT_MS = 5 * 60 * 1000;

/** The programs of the gates, run with Node's `child_process`. */
export class NodeProcesses implements Processes {
	readonly #node: string;
	readonly #stopGraceMs: number;

	constructor(options: NodeProcessesOptions = {}) {
		this.#node = options.node ?? process.execPath;
		this.#stopGraceMs = options.stopGraceMs ?? 10_000;
	}

	async run(
		program: string,
		args: readonly string[],
		options: RunOptions,
	): Promise<CommandResult> {
		const child = spawn(program, args, {
			cwd: options.cwd,
			env: { ...process.env, ...options.env },
			stdio: ["ignore", "pipe", "pipe"],
			timeout: RUN_TIMEOUT_MS,
		});
		let output = "";
		// Decoded by the stream, so a character split across two chunks stays whole.
		child.stdout.setEncoding("utf8").on("data", (text) => (output += text));
		child.stderr.setEncoding("utf8").on("data", (text) => (output += text));
		return new Promise((resolve, reject) => {
			child.on("error", reject);
			child.on("close", (code, signal) => {
				resolve({ code: exitCode(code, signal), output });
			});
		});
	}

	startWatched(
		program: string,
		args: readonly string[],
		options: WatchedOptions,
	): WatchedProcess {
		const watchdog = watchdogSpawn(program, args, {
			cwd: options.cwd,
			pidFile: options.pidFile,
			node: this.#node,
			stopGraceMs: this.#stopGraceMs,
		});
		const child = spawn(watchdog.command, watchdog.args, watchdog.options);
		if (child.stdout) {
			createInterface({ input: child.stdout }).on("line", options.onLine);
		}
		const exited = new Promise<number>((resolve) => {
			child.on("error", () => resolve(127));
			child.on("close", (code, signal) => resolve(exitCode(code, signal)));
		});
		return { exited, stop: () => child.kill("SIGTERM") };
	}

	async commandLine(pid: number): Promise<string | undefined> {
		// `-ww`: the whole line, however wide; `ps` answers 1 for no process.
		const ps = ["-ww", "-o", "command=", "-p", String(pid)];
		const { code, output } = await this.run("ps", ps, { cwd: "/" });
		return code === 0 ? output.replace(/\n$/, "") : undefined;
	}

	signal(pid: number, signal: "SIGTERM" | "SIGKILL"): void {
		try {
			process.kill(pid, signal);
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
		}
	}
}

/**
 * How `startWatched` starts a program under its watchdog: Node runs the
 * watchdog script, with a pipe as its stdin that the app never writes to.
 * Exported so a test can start a watchdog from a stand-in app the same way.
 */
export function watchdogSpawn(
	program: string,
	args: readonly string[],
	settings: { cwd: string; pidFile: string; node: string; stopGraceMs: number },
): WatchdogSpawn {
	return {
		command: settings.node,
		args: [
			"-e",
			WATCHDOG,
			settings.pidFile,
			String(settings.stopGraceMs),
			program,
			...args,
		],
		options: {
			cwd: settings.cwd,
			env: { ...process.env, ELECTRON_RUN_AS_NODE: "1" },
			stdio: ["pipe", "pipe", "ignore"],
		},
	};
}

/** A program's exit code, or 128 plus the number of the signal that ended it. */
function exitCode(code: number | null, signal: NodeJS.Signals | null): number {
	if (code !== null) return code;
	return 128 + (signal ? constants.signals[signal] : 0);
}
