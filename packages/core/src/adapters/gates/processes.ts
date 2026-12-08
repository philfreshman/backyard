/**
 * The programs the gates adapter runs on the Mac, so the tests of
 * `RunnerGates` can put `FakeProcesses` in their place. `NodeProcesses` runs
 * them with Node's `child_process`.
 */
export interface Processes {
	/**
	 * Runs a program to its end, such as `tar` or `Runner.Listener configure`,
	 * and answers its exit code and output. Throws when it cannot be started.
	 */
	run(
		program: string,
		args: readonly string[],
		options: RunOptions,
	): Promise<CommandResult>;
	/**
	 * Starts a long-running program, a gate's `Runner.Listener run`, under a
	 * watchdog that stops it with SIGTERM when the app ends, also when the
	 * app crashes or is killed with `kill -9`. The watchdog writes the
	 * program's PID to `pidFile`, so a later start of the app can find a
	 * program left over by a watchdog that was killed too.
	 */
	startWatched(
		program: string,
		args: readonly string[],
		options: WatchedOptions,
	): WatchedProcess;
	/**
	 * The command line of the process with this PID, such as
	 * `/data/gates/me/app/bin/Runner.Listener run`; undefined when none runs.
	 */
	commandLine(pid: number): Promise<string | undefined>;
	/** Sends a signal to a process. A process that is gone is no error. */
	signal(pid: number, signal: "SIGTERM" | "SIGKILL"): void;
}

export interface RunOptions {
	/** The folder the program runs in. Absolute path. */
	cwd: string;
	/**
	 * Added to the app's environment. Secrets go here, never into the
	 * arguments, which every user of the Mac can read with `ps`.
	 */
	env?: Record<string, string>;
}

export interface CommandResult {
	code: number;
	/** What it printed, stdout and stderr together. */
	output: string;
}

export interface WatchedOptions {
	/** The folder the program runs in. Absolute path. */
	cwd: string;
	/** Where the watchdog writes the program's PID. Absolute path. */
	pidFile: string;
	/** Called with each line the program prints, stdout and stderr. */
	onLine: (line: string) => void;
}

/** A program running under its watchdog. */
export interface WatchedProcess {
	/**
	 * Resolves once the program and its watchdog have ended, with the
	 * program's exit code: 128 plus the signal's number when a signal ended
	 * it, 127 when it could not be started or its PID file not written.
	 */
	readonly exited: Promise<number>;
	/**
	 * Stops the program: its watchdog sends it SIGTERM, and SIGKILL when it
	 * has not ended a few seconds later. `exited` tells when it has.
	 */
	stop(): void;
}
