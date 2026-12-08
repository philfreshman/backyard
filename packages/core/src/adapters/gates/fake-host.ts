/**
 * The Mac in memory, for the tests of `RunnerGates`: its files, its programs
 * and GitHub's runner releases.
 */
import { createHash } from "node:crypto";
import { dirname } from "node:path";
import type { Files } from "./files.ts";
import type {
	CommandResult,
	Processes,
	RunOptions,
	WatchedOptions,
	WatchedProcess,
} from "./processes.ts";
import type { RunnerReleases } from "./releases.ts";

/** A file in `FakeFiles`. Hard links share one object, as they share an inode. */
interface FakeFile {
	text: string;
	executable: boolean;
}

/** Files in memory. */
export class FakeFiles implements Files {
	readonly files = new Map<string, FakeFile>();
	readonly folders = new Set<string>(["/"]);

	async exists(path: string): Promise<boolean> {
		return this.files.has(path) || this.folders.has(path);
	}

	async list(folder: string): Promise<string[]> {
		const names = [...this.files.keys(), ...this.folders]
			.filter((path) => path !== "/" && dirname(path) === folder)
			.map((path) => path.slice(folder.length + 1));
		return names.sort();
	}

	async readText(path: string): Promise<string | undefined> {
		return this.files.get(path)?.text;
	}

	async writeText(
		path: string,
		text: string,
		options: { executable?: boolean } = {},
	): Promise<void> {
		await this.makeFolder(dirname(path));
		this.files.set(path, { text, executable: options.executable ?? false });
	}

	async makeFolder(path: string): Promise<void> {
		for (let folder = path; !this.folders.has(folder);) {
			this.folders.add(folder);
			folder = dirname(folder);
		}
	}

	async linkTree(from: string, to: string): Promise<void> {
		if (!this.folders.has(from)) throw new Error(`No folder ${from}`);
		await this.makeFolder(to);
		for (const [path, file] of this.#under(this.files, from)) {
			await this.makeFolder(dirname(to + path.slice(from.length)));
			this.files.set(to + path.slice(from.length), file);
		}
	}

	/** Like rename(2), it cannot replace a folder that holds anything. */
	async rename(from: string, to: string): Promise<void> {
		if (!(await this.exists(from))) throw new Error(`No ${from}`);
		if ((await this.list(to)).length > 0) throw new Error(`${to} is not empty`);
		for (const [path, file] of this.#under(this.files, from)) {
			this.files.delete(path);
			this.files.set(to + path.slice(from.length), file);
		}
		for (const [path] of this.#under(this.folders, from)) {
			this.folders.delete(path);
			this.folders.add(to + path.slice(from.length));
		}
	}

	async remove(path: string): Promise<void> {
		for (const [each] of this.#under(this.files, path)) this.files.delete(each);
		for (const [each] of this.#under(this.folders, path)) {
			this.folders.delete(each);
		}
	}

	async sha256(path: string): Promise<string> {
		const file = this.files.get(path);
		if (!file) throw new Error(`No file ${path}`);
		return sha256(file.text);
	}

	/** The entries at `path` and under it. */
	#under<Value>(
		entries: Map<string, Value> | Set<string>,
		path: string,
	): Array<[string, Value]> {
		const all: Array<[string, Value]> =
			entries instanceof Map
				? [...entries]
				: [...entries].map((each) => [each, undefined as Value]);
		return all.filter(([each]) => each === path || each.startsWith(`${path}/`));
	}
}

/** A program `FakeProcesses.run` ran. */
export interface FakeRun {
	program: string;
	args: readonly string[];
	options: RunOptions;
}

/** A program started under its watchdog in `FakeProcesses`. */
class FakeWatched implements WatchedProcess {
	readonly exited: Promise<number>;
	/** Whether the app asked it to stop. */
	stopped = false;
	#exit: (code: number) => void = () => undefined;

	constructor(
		readonly pid: number,
		readonly program: string,
		readonly args: readonly string[],
		readonly options: WatchedOptions,
		readonly onExit: () => void,
	) {
		this.exited = new Promise((resolve) => (this.#exit = resolve));
	}

	/** The program prints a line. */
	print(line: string): void {
		this.options.onLine(line);
	}

	/** The program ends with `code`. */
	exit(code: number): void {
		this.onExit();
		this.#exit(code);
	}

	/** Its watchdog sends it SIGTERM, and a gate ends cleanly. */
	stop(): void {
		this.stopped = true;
		this.exit(0);
	}
}

/**
 * Programs in memory. `onRun` answers each run, and a test lets a watched
 * program print lines and end. `commandLines` holds the processes that run,
 * by PID, for the check of leftover gates.
 */
export class FakeProcesses implements Processes {
	readonly runs: FakeRun[] = [];
	readonly started: FakeWatched[] = [];
	/** The command line of every process that runs, by PID. */
	readonly commandLines = new Map<number, string>();
	readonly signals: Array<{ pid: number; signal: string }> = [];
	/** The processes that do not end on SIGTERM, only on SIGKILL. */
	readonly ignoreSigterm = new Set<number>();
	/** Thrown by the next `startWatched`, as `spawn` throws for E2BIG. */
	startError: Error | undefined;
	/** Answers a run. By default every program ends with 0 and prints nothing. */
	onRun: (run: FakeRun) => CommandResult | Promise<CommandResult> = () => ({
		code: 0,
		output: "",
	});
	#lastPid = 1000;

	async run(
		program: string,
		args: readonly string[],
		options: RunOptions,
	): Promise<CommandResult> {
		const run = { program, args, options };
		this.runs.push(run);
		return this.onRun(run);
	}

	startWatched(
		program: string,
		args: readonly string[],
		options: WatchedOptions,
	): FakeWatched {
		const error = this.startError;
		this.startError = undefined;
		if (error) throw error;
		this.#lastPid += 1;
		const pid = this.#lastPid;
		this.commandLines.set(pid, [program, ...args].join(" "));
		const watched = new FakeWatched(pid, program, args, options, () =>
			this.commandLines.delete(pid),
		);
		this.started.push(watched);
		return watched;
	}

	async commandLine(pid: number): Promise<string | undefined> {
		return this.commandLines.get(pid);
	}

	/** A signalled process ends at once, unless it ignores SIGTERM. */
	signal(pid: number, signal: "SIGTERM" | "SIGKILL"): void {
		this.signals.push({ pid, signal });
		if (signal === "SIGTERM" && this.ignoreSigterm.has(pid)) return;
		this.commandLines.delete(pid);
	}

	/** The last program started under a watchdog. */
	get last(): FakeWatched {
		const last = this.started.at(-1);
		if (!last) throw new Error("No program started");
		return last;
	}
}

/**
 * GitHub's runner releases in memory. A downloaded package is a file whose
 * text names its version; `FakeProcesses` unpacks it with `unpackRunner`.
 */
export class FakeReleases implements RunnerReleases {
	readonly downloads: string[] = [];
	/** What the release notes give, by version; by default the right SHA-256. */
	readonly shas = new Map<string, string>();

	constructor(readonly files: FakeFiles) {}

	async sha256(version: string): Promise<string> {
		return this.shas.get(version) ?? sha256(runnerPackage(version));
	}

	async download(version: string, file: string): Promise<void> {
		this.downloads.push(version);
		await this.files.writeText(file, runnerPackage(version));
	}
}

/**
 * What `tar -xzf <package> -C <folder>` makes of a fake package: the parts
 * of the runner that matter to a gate, each naming the version.
 */
export async function unpackRunner(
	files: FakeFiles,
	args: readonly string[],
): Promise<void> {
	const [, packageFile, , folder] = args;
	const text = await files.readText(packageFile ?? "");
	const version = text?.replace("runner package ", "");
	if (!folder || !version) throw new Error(`Cannot unpack ${args.join(" ")}`);
	const program = { executable: true };
	await files.writeText(
		`${folder}/bin/Runner.Listener`,
		`listener ${version}`,
		program,
	);
	await files.writeText(`${folder}/bin/Runner.Worker`, `worker ${version}`, {
		executable: true,
	});
	await files.writeText(`${folder}/bin/Runner.Worker.dll`, `worker ${version}`);
	await files.writeText(`${folder}/bin/de/Runner.resources.dll`, version);
	await files.writeText(
		`${folder}/externals/node24/bin/node`,
		version,
		program,
	);
	await files.writeText(`${folder}/run.sh`, version, program);
}

function runnerPackage(version: string): string {
	return `runner package ${version}`;
}

function sha256(text: string): string {
	return createHash("sha256").update(text).digest("hex");
}
