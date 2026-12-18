// core's test-support entry: a real core on in-memory adapters, for the
// apps' tests. Only test files may import it (see "Zones inside core" in
// docs/app.md); the apps themselves import `index.ts`.
import { FakeClock } from "./adapters/clock/fake.ts";
import { FakeContainerEngine } from "./adapters/docker/fake.ts";
import { FakeGates } from "./adapters/gates/fake.ts";
import { FakeGitHub } from "./adapters/github/fake.ts";
import { FakeKeepAwake } from "./adapters/keep-awake/fake.ts";
import { memoryLoginItem } from "./adapters/login-item/login-item.ts";
import {
	FakeJobFolders,
	FakeJobLogs,
	MemoryStore,
	MemoryTokens,
} from "./adapters/storage/fake.ts";
import { SqliteHistory } from "./adapters/storage/history.ts";
import type { RepoList } from "./adapters/storage/repo-list.ts";
import { answerMessage } from "./app/control/handlers.ts";
import { Core, type CoreEvent } from "./app/core.ts";
import type { Answer, Status } from "./rules/messages.ts";
import {
	changeSettings,
	type Settings,
	type SettingsChange,
	settingsSchema,
} from "./rules/settings.ts";

export { GateError } from "./adapters/gates/gates.ts";
export { GitHubError } from "./adapters/github/github.ts";

/** How long `start` and `nextRound` wait for a round to end, in real time. */
const ROUND_TIMEOUT_MS = 2000;

/** What a memory core holds before it starts. */
export interface MemoryCoreSetup {
	/** The repos the repo list holds. */
	repos?: RepoList["repos"];
	/** Changes to the default settings, as `set-settings` takes them. */
	settings?: SettingsChange;
}

/**
 * Backyard's real core on in-memory adapters, for the window's and the
 * CLI's tests: it answers their messages as the app does, through the
 * same handlers as the IPC and the control socket. A test reaches the
 * outside world core sees through the fakes, such as `gates` or `history`,
 * and moves core on, round by round, with `nextRound`.
 */
export class MemoryCore {
	readonly gates = new FakeGates();
	readonly github = new FakeGitHub();
	readonly engine = new FakeContainerEngine();
	readonly history = new SqliteHistory(":memory:");
	readonly jobLogs = new FakeJobLogs();
	readonly clock = new FakeClock();
	/** The tokens core keeps, the `RUNNER_STATUS_TOKEN` value among them. */
	readonly tokens = new MemoryTokens({ runnerStatus: "runner-status-token" });
	readonly #core: Core;

	constructor(setup: MemoryCoreSetup = {}) {
		this.#core = new Core({
			settings: new MemoryStore(settingsWith(setup.settings ?? {})),
			repos: new MemoryStore<RepoList>({ repos: setup.repos ?? [] }),
			tokens: this.tokens,
			loginItem: memoryLoginItem(),
			keepAwake: new FakeKeepAwake(),
			jobFolders: new FakeJobFolders(),
			quitApp: () => undefined,
			gates: this.gates,
			github: this.github,
			engine: this.engine,
			history: this.history,
			jobLogs: this.jobLogs,
			clock: this.clock,
		});
	}

	/**
	 * Starts core, and resolves once its first round has ended, or once its
	 * start failed: `status` then says why.
	 */
	async start(): Promise<void> {
		const started = await this.#core.start().then(
			() => true,
			() => false,
		);
		if (started) await this.#roundEnded();
	}

	/** Core's status now, as `status` answers it. */
	status(): Status {
		return this.#core.status();
	}

	/** Answers a message as the window's IPC brings it, or core's error answer. */
	answer(input: unknown): Promise<Answer> {
		return answerMessage(this.#core, input);
	}

	/** Calls `listener` with every event of core. Answers a function that stops the calls. */
	onEvent(listener: (event: CoreEvent) => void): () => void {
		return this.#core.onEvent(listener);
	}

	/** Moves the clock on to core's next round, and resolves once it has ended. */
	async nextRound(): Promise<void> {
		const wakeAt = this.clock.nextWakeAt;
		if (!wakeAt) throw new Error("Core waits for no round: start it first");
		this.clock.advance(wakeAt.getTime() - this.clock.now().getTime());
		await this.#roundEnded();
	}

	/** Resolves once core sleeps until its next round. */
	async #roundEnded(): Promise<void> {
		const deadline = Date.now() + ROUND_TIMEOUT_MS;
		while (this.clock.sleeping === 0) {
			if (Date.now() > deadline) {
				throw new Error("Core's round did not end in time");
			}
			await new Promise((resolve) => setTimeout(resolve, 1));
		}
	}
}

/**
 * The status of a core that runs, with Docker ready and no repo, with
 * `changes` made: for tests of code that only reads a status, such as the
 * menu bar's.
 */
export function statusWith(changes: Partial<Status> = {}): Status {
	const started = { state: "running", dockerReady: true } as const;
	return { ...new MemoryCore().status(), ...started, ...changes };
}

/** The default settings with `change` made; throws when core would refuse it. */
function settingsWith(change: SettingsChange): Settings {
	const result = changeSettings(settingsSchema.parse({}), change);
	if (!result.ok) throw new Error(result.message);
	return result.settings;
}
