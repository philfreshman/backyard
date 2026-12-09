import { describe, expect, test } from "vite-plus/test";
import { FakeClock } from "../adapters/clock/fake.ts";
import { FakeContainerEngine } from "../adapters/docker/fake.ts";
import { FakeGates } from "../adapters/gates/fake.ts";
import { GateError, RUNNER_VERSION } from "../adapters/gates/gates.ts";
import { FakeGitHub } from "../adapters/github/fake.ts";
import { GitHubError } from "../adapters/github/github.ts";
import {
	FakeJobFolders,
	FakeJobLogs,
	MemoryStore,
} from "../adapters/storage/fake.ts";
import { SqliteHistory } from "../adapters/storage/history.ts";
import type { RepoList } from "../adapters/storage/repo-list.ts";
import type { Store } from "../adapters/storage/store.ts";
import { type Settings, settingsSchema } from "../rules/settings.ts";
import { Core, type CoreEvent } from "./core.ts";

function repo(name: string, paused = false) {
	return { name, paused, dockerAccess: false };
}

const defaultSettings = settingsSchema.parse({});

/** A store whose stored value could not be read and was kept as `backup`. */
function unreadable<Value>(defaults: Value, backup: string): Store<Value> {
	return {
		load: async () => ({ value: defaults, backup }),
		save: async () => undefined,
	};
}

/** Gates whose `install` ends only when the test calls `finishInstalling`. */
class SlowGates extends FakeGates {
	#finish = () => {};
	readonly #held = new Promise<void>((resolve) => (this.#finish = resolve));
	installing = false;

	override async install(version: string): Promise<void> {
		this.installing = true;
		await this.#held;
		return super.install(version);
	}

	finishInstalling(): void {
		this.#finish();
	}
}

/** Waits until `check` holds, for at most two seconds of real time. */
async function until(check: () => boolean): Promise<void> {
	const deadline = Date.now() + 2_000;
	while (!check()) {
		if (Date.now() > deadline) throw new Error("Timed out");
		await new Promise((resolve) => setTimeout(resolve, 2));
	}
}

/** The fakes core runs on, which a test may pass in. */
interface Fakes {
	settings: Store<Settings>;
	repos: Store<RepoList>;
	gates: FakeGates;
	github: FakeGitHub;
	engine: FakeContainerEngine;
	clock: FakeClock;
}

function coreWith(repos: RepoList["repos"], fakes: Partial<Fakes> = {}) {
	const all = {
		settings: new MemoryStore(defaultSettings),
		repos: new MemoryStore<RepoList>({ repos }),
		gates: new FakeGates(),
		github: new FakeGitHub(),
		engine: new FakeContainerEngine(),
		history: new SqliteHistory(":memory:"),
		jobLogs: new FakeJobLogs(),
		jobFolders: new FakeJobFolders(),
		clock: new FakeClock(),
		...fakes,
	};
	const core = new Core(all);
	const events: CoreEvent[] = [];
	core.onEvent((event) => events.push(event));
	const polls = () =>
		all.github.calls.filter(({ method }) => method === "poll").length;
	return { core, events, polls, ...all };
}

describe("Core", () => {
	test("start runs the job loop, which brings the gate of every repo that is not paused online", async () => {
		const { core, gates } = coreWith([
			repo("me/app"),
			repo("me/paused", true),
			repo("me/site"),
		]);

		await core.start();

		await until(() => gates.running.size === 2);
		expect(gates.running).toEqual(new Set(["me/app", "me/site"]));
	});

	test("start stops the gates left over from an earlier run and installs the runner before any gate starts", async () => {
		const { core, gates } = coreWith([repo("me/app")]);

		await core.start();

		await until(() => gates.running.size === 1);
		expect(gates.calls.map(({ method }) => method)).toEqual([
			"stopLeftovers",
			"install",
			"add",
			"start",
		]);
		expect(gates.installed).toBe(RUNNER_VERSION);
	});

	test("runs a round every pollSeconds", async () => {
		const { core, clock, polls } = coreWith([repo("me/app")], {
			settings: new MemoryStore(
				settingsSchema.parse({ github: { pollSeconds: 5 } }),
			),
		});

		await core.start();
		await until(() => clock.sleeping === 1);
		expect(polls()).toBe(1);
		expect(clock.nextWakeAt).toEqual(new Date("2026-12-01T10:00:05Z"));

		clock.advance(5_000);
		await until(() => polls() === 2);
	});

	test("waits as long as GitHub asks before the next round", async () => {
		const github = new FakeGitHub();
		const retryAt = new Date("2026-12-01T10:01:00Z");
		github.failNext("poll", new GitHubError("Rate limited", 403, retryAt));
		const { core, clock } = coreWith([repo("me/app")], { github });

		await core.start();

		await until(() => clock.sleeping === 1);
		expect(clock.nextWakeAt).toEqual(retryAt);
	});

	test("a round that fails is reported, and the next one still comes", async () => {
		const engine = new FakeContainerEngine();
		engine.isReachable = () => Promise.reject(new Error("Broken"));
		const { core, clock, events, polls } = coreWith([repo("me/app")], {
			engine,
		});

		await core.start();
		await until(() => clock.sleeping === 1);
		expect(events).toContainEqual({
			type: "error",
			message: "A round of the job loop failed: Broken",
		});

		engine.isReachable = () => Promise.resolve(true);
		clock.advance(2_000);
		await until(() => polls() === 1);
	});

	test("stop stops every gate, and no round comes after it", async () => {
		const { core, gates, clock, polls } = coreWith([
			repo("me/app"),
			repo("me/site"),
		]);
		await core.start();
		await until(() => gates.running.size === 2);

		await core.stop();

		expect(gates.running).toEqual(new Set());
		expect(clock.sleeping).toBe(0);
		// One round: one poll per repo.
		expect(polls()).toBe(2);
	});

	test("reports every change of a gate's state", async () => {
		const { core, gates, events } = coreWith([repo("me/app")]);
		await core.start();
		await until(() => gates.running.size === 1);
		gates.crash("me/app", "Runner.Listener exited with code 1");

		expect(events.filter(({ type }) => type === "gate")).toEqual([
			{ type: "gate", repo: "me/app", state: "starting" },
			{ type: "gate", repo: "me/app", state: "online" },
			{
				type: "gate",
				repo: "me/app",
				state: "error",
				message: "Runner.Listener exited with code 1",
			},
		]);
	});

	test("a gate that cannot start is reported and keeps no other gate from starting", async () => {
		const gates = new FakeGates();
		gates.failNext("add", new GateError("GitHub refused the registration"));
		const { core, events } = coreWith([repo("me/app"), repo("me/site")], {
			gates,
		});

		await core.start();

		await until(() => gates.running.size === 1);
		expect(gates.running).toEqual(new Set(["me/site"]));
		expect(events).toContainEqual({
			type: "error",
			message:
				"The gate of me/app could not start: GitHub refused the registration",
		});
	});

	test("reports a settings or repos file it could not read, and where it was kept", async () => {
		const { core, events } = coreWith([], {
			settings: unreadable(defaultSettings, "/data/settings-broken-1.json"),
			repos: unreadable({ repos: [] }, "/data/repos-broken-1.json"),
		});

		await core.start();

		expect(events.slice(0, 2)).toEqual([
			{ type: "unreadable-file", backup: "/data/settings-broken-1.json" },
			{ type: "unreadable-file", backup: "/data/repos-broken-1.json" },
		]);
	});

	test("a gate that cannot stop is reported, and stop still waits for the others", async () => {
		const gates = new FakeGates();
		const { core, events } = coreWith([repo("me/app"), repo("me/site")], {
			gates,
		});
		await core.start();
		await until(() => gates.running.size === 2);
		gates.failNext("stop", new GateError("The watchdog did not answer"));

		await core.stop();

		expect(gates.running).toEqual(new Set(["me/app"]));
		expect(events).toContainEqual({
			type: "error",
			message: "The gate of me/app could not stop: The watchdog did not answer",
		});
	});

	test("a stop made while core starts leaves no gate running, and starts nothing more", async () => {
		const { core, gates, github } = coreWith([repo("me/app"), repo("me/site")]);

		const started = core.start();
		await core.stop();
		await started;

		expect(gates.running).toEqual(new Set());
		expect(gates.calls).toEqual([]);
		expect(github.calls).toEqual([]);
	});

	test("a stop made while the runner installs waits for that step to end, and starts no round", async () => {
		const gates = new SlowGates();
		const { core, github } = coreWith([repo("me/app")], { gates });
		const started = core.start();
		await until(() => gates.installing);

		const stopping = core.stop();
		gates.finishInstalling();
		await Promise.all([stopping, started]);

		expect(gates.installed).toBe(RUNNER_VERSION);
		expect(gates.calls.map(({ method }) => method)).toEqual([
			"stopLeftovers",
			"install",
		]);
		expect(github.calls).toEqual([]);
	});
});
