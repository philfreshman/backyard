import { type ChildProcess, spawn } from "node:child_process";
import { closeSync, openSync } from "node:fs";
import { homedir } from "node:os";
import {
	findAppProcess,
	isRunning,
	leftoversOf,
	listProcesses,
	type ProcessInfo,
	signal,
	stillRunning,
} from "./processes.ts";
import { CheckFailed, waitFor } from "./wait.ts";

export interface AppStart {
	/** The repo's root, where `bun run app:dev` runs. */
	repoRoot: string;
	dataFolder: string;
	/** Where the app's console output goes. */
	logPath: string;
	/** The `PATH` the app runs with, the right Node first (`nodePathFor`). */
	path: string;
}

/** How long a leftover process gets to end after SIGTERM, before SIGKILL. */
const LEFTOVER_GRACE_MS = 3_000;

/**
 * One run of `bun run app:dev`, in a process group of its own: a Ctrl+C in
 * the terminal reaches the check only, which then quits the app the way it
 * checks, and every process the run starts can be found by its group. The
 * price: a check killed with SIGKILL leaves the app running, so its own
 * group has to be ended by hand (`kill -TERM -<pid of bun run app:dev>`).
 */
export class AppRun {
	readonly #child: ChildProcess;
	readonly #dataFolder: string;
	#exit: string | undefined;
	#app: ProcessInfo | undefined;
	#quitting: Promise<void> | undefined;

	private constructor(child: ChildProcess, dataFolder: string) {
		this.#child = child;
		this.#dataFolder = dataFolder;
		child.on("exit", (code, name) => {
			this.#exit = name ? `ended by ${name}` : `exited with code ${code}`;
		});
	}

	/** Starts the app on `dataFolder`, with its output in `logPath`. */
	static start(options: AppStart): AppRun {
		const log = openSync(options.logPath, "w", 0o600);
		try {
			const child = spawn("bun", ["run", "app:dev"], {
				cwd: options.repoRoot,
				env: appEnvironment(options),
				stdio: ["ignore", log, log],
				detached: true,
			});
			if (child.pid === undefined) {
				throw new CheckFailed("`bun run app:dev` could not start");
			}
			return new AppRun(child, options.dataFolder);
		} finally {
			closeSync(log);
		}
	}

	/** How `bun run app:dev` ended, or `undefined` while it runs. */
	get exit(): string | undefined {
		return this.#exit;
	}

	/** The app's process group, led by `bun run app:dev`. */
	get #group(): number {
		return this.#child.pid as number;
	}

	/** The app's main process: Electron's, which core runs in. */
	async findApp(): Promise<ProcessInfo | undefined> {
		this.#app ??= findAppProcess(await listProcesses(), this.#group);
		return this.#app;
	}

	/**
	 * Quits the app with SIGTERM, as `kill` would, and waits up to `limitMs`
	 * until it and `bun run app:dev` have ended. Before the app's own
	 * process is known (the bundle is still being built), the whole group
	 * gets the SIGTERM. A second call waits for the first quit.
	 */
	quit(limitMs: number): Promise<void> {
		this.#quitting ??= this.#quit(limitMs);
		return this.#quitting;
	}

	async #quit(limitMs: number): Promise<void> {
		const app = await this.#stillTheApp();
		if (app) signal(app.pid, "SIGTERM");
		else if (this.#exit === undefined) signal(-this.#group, "SIGTERM");
		await waitFor(() => (this.#ended(app) ? true : undefined), {
			what: "the app to quit",
			limitMs,
		});
	}

	/**
	 * Ends every process of the run that is still there: SIGTERM, then
	 * SIGKILL to those still running after a grace time. Answers the
	 * processes it found.
	 */
	async endLeftovers(): Promise<ProcessInfo[]> {
		const leftovers = leftoversOf(await listProcesses(), {
			group: this.#group,
			dataFolder: this.#dataFolder,
			checker: process.pid,
		});
		for (const info of leftovers) signal(info.pid, "SIGTERM");
		const ended = () =>
			leftovers.every((info) => !isRunning(info.pid)) ? true : undefined;
		await waitFor(ended, {
			what: "the leftover processes to end",
			limitMs: LEFTOVER_GRACE_MS,
		}).catch(() => {
			for (const info of leftovers) signal(info.pid, "SIGKILL");
		});
		return leftovers;
	}

	/** The app's process, if it still runs as itself. */
	async #stillTheApp(): Promise<ProcessInfo | undefined> {
		const known = this.#app ?? (await this.findApp());
		return known && stillRunning(await listProcesses(), known);
	}

	#ended(app: ProcessInfo | undefined): boolean {
		return this.#exit !== undefined && !(app && isRunning(app.pid));
	}
}

/**
 * The environment of the app: the scratch data folder, the `PATH` with the
 * right Node, and OrbStack's Docker unless `DOCKER_HOST` names another (the
 * app finds no Docker otherwise, see "Known limitations" in
 * docs/known-limitations.md).
 */
function appEnvironment(options: AppStart): NodeJS.ProcessEnv {
	return {
		...process.env,
		PATH: options.path,
		BACKYARD_DATA_FOLDER: options.dataFolder,
		DOCKER_HOST:
			process.env.DOCKER_HOST ??
			`unix://${homedir()}/.orbstack/run/docker.sock`,
	};
}
