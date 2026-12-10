import { setTimeout as delay } from "node:timers/promises";
import type { GitHub, RepoName } from "../github/github.ts";
import type { Files } from "./files.ts";
import { type GateEvent, GateError, type Gates } from "./gates.ts";
import type { Processes, RunOptions, WatchedProcess } from "./processes.ts";
import type { RunnerReleases } from "./releases.ts";

export interface RunnerGatesOptions {
	/**
	 * The app's data folder. The runner program goes into
	 * `runner/<version>/`, each gate into `gates/<owner>/<repo>/`.
	 */
	dataFolder: string;
	/** Hands out the tokens that register and remove a gate. */
	github: GitHub;
	processes: Processes;
	files: Files;
	releases: RunnerReleases;
	/**
	 * How long a gate waits before it starts again after a retryable error.
	 * Default 5 s, as the runner's `run.sh`.
	 */
	restartDelayMs?: number;
	/**
	 * How long a gate left over from an earlier run gets to end after
	 * SIGTERM before it gets SIGKILL. Default 10 s.
	 */
	leftoverGraceMs?: number;
}

/** Every gate's name and only label. No job may ask for it. */
const GATE_LABEL = "backyard-gate";
const GATE_NAME = GATE_LABEL;

/**
 * Where the runner reads a command-line argument from the environment: the
 * token goes there, because every user of the Mac can read the arguments
 * with `ps`.
 */
const TOKEN_VARIABLE = "ACTIONS_RUNNER_INPUT_TOKEN";

/**
 * A gate's `Runner.Worker`, the program that runs a job: a job that names
 * `backyard-gate` fails at once with this message and runs no step.
 */
const STUB_WORKER =
	'#!/bin/sh\necho "A Backyard gate never runs jobs." >&2\nexit 1\n';

/** The file in a gate's `bin/` that names the runner version it links to. */
const VERSION_FILE = ".backyard-runner-version";

/**
 * The listener's exit code for an error worth trying again, such as no
 * network at its start. `run.sh` starts it again after 5 s.
 */
const RETRYABLE = 2;

/** How often to look whether a leftover gate has ended. */
const POLL_MS = 100;

/** What the listener prints once it is connected and online. */
const LISTENING = "Listening for Jobs";

/** A gate the app runs. */
interface RunningGate {
	/** As the app named it. */
	repo: RepoName;
	folder: string;
	/** Its listener under its watchdog; none while it waits to start again. */
	process?: WatchedProcess;
	/** The app is stopping it. */
	stopping: boolean;
	/** Starts it again after a retryable error. */
	restart?: NodeJS.Timeout;
	/** The listener's last line, for the error when it ends. */
	lastLine?: string;
}

/**
 * The gates, run with GitHub's runner program: one shared install of it,
 * and per repo a folder whose `bin/` holds hard links to it and a stub in
 * place of `Runner.Worker`, so a gate can never run a job (see "Gate
 * runners" in docs/job-flow.md).
 */
export class RunnerGates implements Gates {
	readonly #files: Files;
	readonly #processes: Processes;
	readonly #releases: RunnerReleases;
	readonly #github: GitHub;
	readonly #runnerFolder: string;
	readonly #gatesFolder: string;
	readonly #restartDelayMs: number;
	readonly #leftoverGraceMs: number;
	/** The gates the app runs, by folder. */
	readonly #running = new Map<string, RunningGate>();
	/**
	 * The last call for each gate, by folder: each call waits for the one
	 * before it, so a stop made while the gate starts is never lost.
	 */
	readonly #calls = new Map<string, Promise<unknown>>();
	readonly #listeners = new Set<(event: GateEvent) => void>();
	/** The runner version the gates run, once `install` has it. */
	#version: string | undefined;

	constructor(options: RunnerGatesOptions) {
		this.#files = options.files;
		this.#processes = options.processes;
		this.#releases = options.releases;
		this.#github = options.github;
		this.#runnerFolder = `${options.dataFolder}/runner`;
		this.#gatesFolder = `${options.dataFolder}/gates`;
		this.#restartDelayMs = options.restartDelayMs ?? 5_000;
		this.#leftoverGraceMs = options.leftoverGraceMs ?? 10_000;
	}

	async install(version: string): Promise<void> {
		await this.#download(version);
		this.#version = version;
		for (const folder of await this.#gateFolders()) {
			await this.#inTurn(folder, () => this.#moveGate(folder, version));
		}
		for (const name of await this.#files.list(this.#runnerFolder)) {
			if (name !== version) {
				await this.#files.remove(`${this.#runnerFolder}/${name}`);
			}
		}
	}

	async add(repo: RepoName): Promise<void> {
		const folder = this.#gateFolder(repo);
		return this.#inTurn(folder, () => this.#add(repo, folder));
	}

	async start(repo: RepoName): Promise<void> {
		const folder = this.#gateFolder(repo);
		return this.#inTurn(folder, () => this.#start(repo, folder));
	}

	async stop(repo: RepoName): Promise<void> {
		const folder = this.#gateFolder(repo);
		return this.#inTurn(folder, () => this.#stop(folder));
	}

	async remove(repo: RepoName): Promise<void> {
		const folder = this.#gateFolder(repo);
		return this.#inTurn(folder, () => this.#remove(repo, folder));
	}

	async stopLeftovers(): Promise<void> {
		for (const folder of await this.#gateFolders()) {
			await this.#inTurn(folder, () => this.#stopLeftover(folder));
		}
	}

	onEvent(listener: (event: GateEvent) => void): () => void {
		this.#listeners.add(listener);
		return () => this.#listeners.delete(listener);
	}

	/** Runs `call` once every call made before it for the gate has ended. */
	#inTurn<T>(folder: string, call: () => Promise<T>): Promise<T> {
		const result = (this.#calls.get(folder) ?? Promise.resolve()).then(call);
		this.#calls.set(
			folder,
			result.catch(() => undefined),
		);
		return result;
	}

	async #add(repo: RepoName, folder: string): Promise<void> {
		if (await this.#files.exists(`${folder}/.runner`)) return;
		try {
			await this.#buildBin(folder);
			await this.#register(repo, folder);
		} catch (error) {
			// Half a gate would keep its runner version's files on disk.
			await this.#files.remove(folder);
			throw error;
		}
	}

	async #register(repo: RepoName, folder: string): Promise<void> {
		const { token } = await this.#github.createRegistrationToken(repo);
		await this.#runOrThrow(
			`Registering the gate of ${repo}`,
			`${folder}/bin/Runner.Listener`,
			[
				"configure",
				"--unattended",
				"--url",
				`https://github.com/${repo}`,
				"--name",
				GATE_NAME,
				"--no-default-labels",
				"--labels",
				GATE_LABEL,
				"--disableupdate",
				"--work",
				"_work",
				"--replace",
			],
			{ cwd: folder, env: { [TOKEN_VARIABLE]: token } },
			token,
		);
	}

	async #start(repo: RepoName, folder: string): Promise<void> {
		if (this.#running.has(folder)) return;
		if (!(await this.#files.exists(`${folder}/.runner`))) {
			throw new GateError(`${repo} has no gate: add it first`);
		}
		const gate: RunningGate = { repo, folder, stopping: false };
		this.#running.set(folder, gate);
		this.#emit({ repo, state: "starting" });
		this.#launch(gate);
	}

	async #stop(folder: string): Promise<void> {
		const gate = this.#running.get(folder);
		if (!gate) return;
		gate.stopping = true;
		clearTimeout(gate.restart);
		if (gate.process) {
			gate.process.stop();
			await gate.process.exited;
		}
		this.#running.delete(folder);
		this.#emit({ repo: gate.repo, state: "offline" });
	}

	async #remove(repo: RepoName, folder: string): Promise<void> {
		await this.#stop(folder);
		if (await this.#files.exists(`${folder}/.runner`)) {
			const { token } = await this.#github.createRemoveToken(repo);
			await this.#runOrThrow(
				`Removing the gate of ${repo}`,
				`${folder}/bin/Runner.Listener`,
				["remove", "--unattended"],
				{ cwd: folder, env: { [TOKEN_VARIABLE]: token } },
				token,
			);
		}
		await this.#files.remove(folder);
	}

	/**
	 * The repo's gate folder, `gates/<owner>/<repo>`. A name that is not a
	 * repo's, such as one with `..`, could point outside the gates' folder.
	 */
	#gateFolder(repo: RepoName): string {
		const [owner, name, ...more] = repo.split("/");
		const valid =
			/^[\w-]+$/.test(owner ?? "") &&
			/^[\w.-]+$/.test(name ?? "") &&
			name !== "." &&
			name !== ".." &&
			more.length === 0;
		if (!valid) {
			throw new GateError(`${repo} is not a repo name like owner/name`);
		}
		return `${this.#gatesFolder}/${repo.toLowerCase()}`;
	}

	/**
	 * Builds the gate's `bin/` from the installed runner: hard links to its
	 * files, and the stub in place of `Runner.Worker`. It builds the new one
	 * beside the old one, so the gate is never left with half a `bin/`.
	 */
	async #buildBin(folder: string): Promise<void> {
		const version = this.#installedVersion();
		const fresh = `${folder}/bin.new`;
		await this.#files.remove(fresh);
		await this.#files.linkTree(`${this.#runnerFolder}/${version}/bin`, fresh);
		await this.#files.remove(`${fresh}/Runner.Worker.dll`);
		await this.#files.writeText(`${fresh}/Runner.Worker`, STUB_WORKER, {
			executable: true,
		});
		await this.#files.writeText(`${fresh}/${VERSION_FILE}`, version);
		await this.#files.remove(`${folder}/bin`);
		await this.#files.rename(fresh, `${folder}/bin`);
	}

	#installedVersion(): string {
		if (this.#version === undefined) {
			throw new GateError("The runner program is not installed yet");
		}
		return this.#version;
	}

	/**
	 * Downloads and unpacks the runner at `version`, unless it is there. It
	 * unpacks into a folder of another name first, so a download or an
	 * unpack cut short is never taken for an install.
	 */
	async #download(version: string): Promise<void> {
		const folder = `${this.#runnerFolder}/${version}`;
		if (await this.#files.exists(`${folder}/bin/Runner.Listener`)) return;
		const download = `${folder}.tar.gz`;
		const partial = `${folder}.partial`;
		try {
			const expected = await this.#releases.sha256(version);
			// What an install cut short by a crash left behind.
			await this.#files.remove(folder);
			await this.#files.remove(partial);
			await this.#files.makeFolder(partial);
			await this.#releases.download(version, download);
			if ((await this.#files.sha256(download)) !== expected) {
				throw new GateError(
					`The runner package ${version} does not have the SHA-256 its release notes give`,
				);
			}
			const tar = ["-xzf", download, "-C", partial];
			await this.#runOrThrow(
				`Unpacking the runner package ${version}`,
				"tar",
				tar,
				{ cwd: this.#runnerFolder },
			);
			await this.#files.rename(partial, folder);
		} finally {
			await this.#files.remove(download);
			await this.#files.remove(partial);
		}
	}

	/**
	 * Runs a program to its end, and unless it ends with 0 throws a
	 * `GateError` that starts with `what` and names its exit code and its
	 * last line, with `secret` blanked out.
	 */
	async #runOrThrow(
		what: string,
		program: string,
		args: readonly string[],
		options: RunOptions,
		secret?: string,
	): Promise<void> {
		const { code, output } = await this.#processes.run(program, args, options);
		if (code === 0) return;
		let lastLine = output.trimEnd().split("\n").at(-1) ?? "";
		if (secret) lastLine = lastLine.replaceAll(secret, "***");
		throw new GateError(`${what} failed with exit code ${code}: ${lastLine}`);
	}

	/**
	 * Moves the gate in `folder` to the runner at `version`, unless its
	 * `bin/` links to it already. A running gate is stopped first and started
	 * again after.
	 */
	async #moveGate(folder: string, version: string): Promise<void> {
		const linked = await this.#files.readText(`${folder}/bin/${VERSION_FILE}`);
		if (linked === version) return;
		const running = this.#running.get(folder);
		if (running) await this.#stop(folder);
		await this.#buildBin(folder);
		if (running) await this.#start(running.repo, folder);
	}

	/** The folders of the registered gates. */
	async #gateFolders(): Promise<string[]> {
		const folders: string[] = [];
		for (const owner of await this.#files.list(this.#gatesFolder)) {
			const ownerFolder = `${this.#gatesFolder}/${owner}`;
			for (const name of await this.#files.list(ownerFolder)) {
				const folder = `${ownerFolder}/${name}`;
				if (await this.#files.exists(`${folder}/.runner`)) folders.push(folder);
			}
		}
		return folders;
	}

	/**
	 * Stops the listener of the gate in `folder` that its PID file names, if
	 * that process still is the listener: SIGTERM, then SIGKILL once the
	 * grace time is up.
	 */
	async #stopLeftover(folder: string): Promise<void> {
		const pidFile = `${folder}/listener.pid`;
		const pid = Number(await this.#files.readText(pidFile));
		const listener = `${folder}/bin/Runner.Listener run`;
		const runs = async () =>
			(await this.#processes.commandLine(pid)) === listener;
		if (Number.isInteger(pid) && pid > 0 && (await runs())) {
			this.#processes.signal(pid, "SIGTERM");
			const deadline = Date.now() + this.#leftoverGraceMs;
			while ((await runs()) && Date.now() < deadline) await delay(POLL_MS);
			if (await runs()) this.#processes.signal(pid, "SIGKILL");
		}
		await this.#files.remove(pidFile);
	}

	/** Starts the gate's listener, and reports when it is online. */
	#launch(gate: RunningGate): void {
		let online = false;
		gate.lastLine = undefined;
		try {
			gate.process = this.#processes.startWatched(
				`${gate.folder}/bin/Runner.Listener`,
				["run"],
				{
					cwd: gate.folder,
					pidFile: `${gate.folder}/listener.pid`,
					onLine: (line) => {
						gate.lastLine = line;
						if (online || !line.includes(LISTENING)) return;
						online = true;
						this.#emit({ repo: gate.repo, state: "online" });
					},
				},
			);
		} catch (error) {
			this.#fail(
				gate,
				`Cannot start Runner.Listener: ${(error as Error).message}`,
			);
			return;
		}
		void gate.process.exited.then((code) => this.#ended(gate, code));
	}

	/** The gate's listener has ended, on purpose or not. */
	#ended(gate: RunningGate, code: number): void {
		gate.process = undefined;
		if (gate.stopping) return;
		const lastLine = gate.lastLine ?? "";
		if (code === RETRYABLE) {
			const message = `Starting again after a retryable error: ${lastLine}`;
			this.#emit({ repo: gate.repo, state: "starting", message });
			gate.restart = setTimeout(() => this.#launch(gate), this.#restartDelayMs);
			return;
		}
		this.#fail(gate, `Runner.Listener exited with code ${code}: ${lastLine}`);
	}

	/** The gate has ended without the app asking it to. */
	#fail(gate: RunningGate, message: string): void {
		this.#running.delete(gate.folder);
		this.#emit({ repo: gate.repo, state: "error", message });
	}

	#emit(event: GateEvent): void {
		for (const listener of this.#listeners) listener(event);
	}
}
