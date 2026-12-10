import { JOB_IMAGE } from "../docker/docker.ts";
import type { RepoName } from "../github/github.ts";

/**
 * Each repo's gate: GitHub's runner program on the Mac, registered with the
 * repo with only the label `backyard-gate`. No job runs on it; while it is
 * online, `pick-runner` sends the repo's jobs to the Mac (see "Gate runners"
 * in docs/job-flow.md). The app gets one passed in, so tests use
 * `FakeGates`; `RunnerGates` is the real one.
 *
 * A gate runs as a child process of the app and stops when the app stops,
 * also when it crashes or is killed. The calls for one repo run one after the
 * other, in the order they were made, so a `stop` made while the gate starts
 * is never lost. Every method throws a `GateError` when the runner program or
 * GitHub refuses; the GitHub adapter's errors, and the file system's, come
 * through unchanged.
 */
export interface Gates {
	/**
	 * Gets the runner program at `version`, the job image's
	 * (`RUNNER_VERSION`), if it is missing: downloads it and checks it
	 * against the SHA-256 in GitHub's release notes. Then moves every gate to
	 * it, stopping and starting again the gates that run, and deletes every
	 * other version. Call it when the app starts, after `stopLeftovers` and
	 * before any other method.
	 */
	install(version: string): Promise<void>;
	/**
	 * Makes the repo's gate folder and registers the gate with the repo, with
	 * a registration token from the GitHub adapter. A gate that is registered
	 * already is left as it is. Does not start it.
	 */
	add(repo: RepoName): Promise<void>;
	/**
	 * Starts the repo's gate, if it does not run already. Its events tell
	 * when it is online. When the runner program ends with a retryable error,
	 * as `run.sh` would, the gate starts again after a few seconds; any
	 * other end the app did not ask for is an `error` event.
	 */
	start(repo: RepoName): Promise<void>;
	/**
	 * Stops the repo's gate cleanly, so GitHub shows it offline within about
	 * a second, and resolves once it has ended. A gate that does not run is
	 * no error.
	 */
	stop(repo: RepoName): Promise<void>;
	/**
	 * Stops the repo's gate, removes its registration with a remove token
	 * from the GitHub adapter, and deletes its folder.
	 */
	remove(repo: RepoName): Promise<void>;
	/**
	 * Stops every gate left running by an earlier run of the app whose
	 * watchdog was killed too. Signals only a process that really is a gate's
	 * runner program, because after a reboot its PID may belong to another
	 * program. Call it first when the app starts, before `install`, so no
	 * gate's `bin/` is rebuilt while a leftover runs from it.
	 */
	stopLeftovers(): Promise<void>;
	/**
	 * Calls `listener` with every change of a gate's state. Answers a
	 * function that stops the calls.
	 */
	onEvent(listener: (event: GateEvent) => void): () => void;
}

/**
 * The runner version of the gates: the job image's, which its tag starts
 * with (`2.338.2-5` is runner 2.338.2), so the gates and the one-time
 * runners always run the same runner.
 */
export const RUNNER_VERSION = JOB_IMAGE.replace(/^.*:/, "").replace(/-.*$/, "");

/** A gate's state, as its events report it. */
export type GateState =
	/** Its runner program started and is connecting to GitHub. */
	| "starting"
	/** It listens for jobs: GitHub shows it online. */
	| "online"
	/** The app stopped it: GitHub shows it offline. */
	| "offline"
	/** It ended without the app asking it to: GitHub shows it offline. */
	| "error";

export interface GateEvent {
	repo: RepoName;
	state: GateState;
	/**
	 * For `error`, what happened, such as the runner's exit code; for a
	 * `starting` after a retryable error, that error.
	 */
	message?: string;
}

/** The runner program or GitHub's downloads refused or failed. */
export class GateError extends Error {
	override readonly name = "GateError";
}
