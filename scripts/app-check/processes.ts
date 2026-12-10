import { execFile } from "node:child_process";
import { promisify } from "node:util";

/** One line of `ps`. */
export interface ProcessInfo {
	pid: number;
	ppid: number;
	/** The process group: the app and everything it starts share one. */
	pgid: number;
	command: string;
}

/** Every process on the Mac, as `ps` lists them. */
export async function listProcesses(): Promise<ProcessInfo[]> {
	// `-ww`: whole command lines, however wide, so a path in them is complete.
	const { stdout } = await promisify(execFile)(
		"ps",
		["-A", "-ww", "-o", "pid=,ppid=,pgid=,command="],
		{ maxBuffer: 64 * 1024 * 1024 },
	);
	return parseProcessTable(stdout);
}

/** The lines of `ps -o pid=,ppid=,pgid=,command=`. */
export function parseProcessTable(output: string): ProcessInfo[] {
	return output.split("\n").flatMap((line) => {
		const match = /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(.*)$/.exec(line);
		if (!match) return [];
		const [, pid, ppid, pgid, command] = match;
		return [
			{
				pid: Number(pid),
				ppid: Number(ppid),
				pgid: Number(pgid),
				command: command ?? "",
			},
		];
	});
}

/** Electron's main process; its helpers and the watchdogs it runs look alike. */
const ELECTRON = /\/Contents\/MacOS\/Electron(?:\s|$)/;

/**
 * The app's main process among the descendants of `root` (`bun run
 * app:dev`): the Electron process nearest to it. The watchdogs run the same
 * executable, one level further down.
 */
export function findAppProcess(
	table: readonly ProcessInfo[],
	root: number,
): ProcessInfo | undefined {
	let level = table.filter((info) => info.ppid === root);
	while (level.length > 0) {
		const app = level.find((info) => ELECTRON.test(info.command));
		if (app) return app;
		const parents = new Set(level.map((info) => info.pid));
		level = table.filter((info) => parents.has(info.ppid));
	}
	return undefined;
}

/**
 * The processes a run of the app left behind: those in its process group,
 * and those that name its data folder, such as a gate that left the group.
 * The check itself and the processes that started it name the folder too
 * (`--data-folder`), and are not left behind.
 */
export function leftoversOf(
	table: readonly ProcessInfo[],
	run: { group: number; dataFolder: string; checker: number },
): ProcessInfo[] {
	const checkers = lineOf(table, run.checker);
	return table.filter(
		(info) =>
			!checkers.has(info.pid) &&
			(info.pgid === run.group || info.command.includes(run.dataFolder)),
	);
}

/** `pid` and every process above it. */
function lineOf(table: readonly ProcessInfo[], pid: number): Set<number> {
	const parents = new Map(table.map((info) => [info.pid, info.ppid]));
	const line = new Set<number>();
	for (let at: number | undefined = pid; at && !line.has(at);) {
		line.add(at);
		at = parents.get(at);
	}
	return line;
}

/**
 * `known` as it runs now, or `undefined` once it has ended: its PID may
 * belong to another program by then.
 */
export function stillRunning(
	table: readonly ProcessInfo[],
	known: ProcessInfo,
): ProcessInfo | undefined {
	return table.find(
		(info) =>
			info.pid === known.pid &&
			info.pgid === known.pgid &&
			info.command === known.command,
	);
}

/** Whether a process with `pid` still runs. */
export function isRunning(pid: number): boolean {
	try {
		process.kill(pid, 0);
		return true;
	} catch (error) {
		return (error as NodeJS.ErrnoException).code === "EPERM";
	}
}

/** Sends `signal` to `pid`; a process that has ended already is fine. */
export function signal(pid: number, name: "SIGTERM" | "SIGKILL"): void {
	try {
		process.kill(pid, name);
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
	}
}
