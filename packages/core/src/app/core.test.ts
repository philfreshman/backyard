import { describe, expect, test } from "vite-plus/test";
import { FakeGates } from "../adapters/gates/fake.ts";
import { GateError, RUNNER_VERSION } from "../adapters/gates/gates.ts";
import { MemoryStore } from "../adapters/storage/fake.ts";
import type { RepoList } from "../adapters/storage/repo-list.ts";
import type { Store } from "../adapters/storage/store.ts";
import { settingsSchema } from "../rules/settings.ts";
import { Core, type CoreAdapters, type CoreEvent } from "./core.ts";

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

/** Gates whose first `add` ends only when the test calls `finishAdding`. */
class SlowGates extends FakeGates {
	#finish = () => {};
	readonly #held = new Promise<void>((resolve) => (this.#finish = resolve));
	/** Resolves once the first `add` was called. */
	readonly adding: Promise<void>;
	#added = () => {};

	constructor() {
		super();
		this.adding = new Promise((resolve) => (this.#added = resolve));
	}

	override async add(repo: string): Promise<void> {
		this.#added();
		await this.#held;
		return super.add(repo);
	}

	finishAdding(): void {
		this.#finish();
	}
}

/** Waits until every promise that can settle now has settled. */
function settled(): Promise<void> {
	return new Promise((resolve) => setImmediate(resolve));
}

function coreWith(
	repos: RepoList["repos"],
	stores: Partial<Pick<CoreAdapters, "settings" | "repos">> = {},
	gates = new FakeGates(),
) {
	const core = new Core({
		settings: new MemoryStore(defaultSettings),
		repos: new MemoryStore<RepoList>({ repos }),
		gates,
		...stores,
	});
	const events: CoreEvent[] = [];
	core.onEvent((event) => events.push(event));
	return { core, gates, events };
}

describe("Core", () => {
	test("start brings the gate of every repo that is not paused online", async () => {
		const { core, gates } = coreWith([
			repo("me/app"),
			repo("me/paused", true),
			repo("me/site"),
		]);

		await core.start();

		expect(gates.running).toEqual(new Set(["me/app", "me/site"]));
	});

	test("start stops the gates left over from an earlier run and installs the runner before any gate starts", async () => {
		const { core, gates } = coreWith([repo("me/app")]);

		await core.start();

		expect(gates.calls.map(({ method }) => method)).toEqual([
			"stopLeftovers",
			"install",
			"add",
			"start",
		]);
		expect(gates.installed).toBe(RUNNER_VERSION);
	});

	test("stop stops every gate that start started", async () => {
		const { core, gates } = coreWith([repo("me/app"), repo("me/site")]);
		await core.start();

		await core.stop();

		expect(gates.running).toEqual(new Set());
	});

	test("reports every change of a gate's state", async () => {
		const { core, gates, events } = coreWith([repo("me/app")]);
		await core.start();
		gates.crash("me/app", "Runner.Listener exited with code 1");

		expect(events).toEqual([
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
		const { core, gates, events } = coreWith([repo("me/app"), repo("me/site")]);
		gates.failNext("add", new GateError("GitHub refused the registration"));

		await core.start();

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

		expect(events).toEqual([
			{ type: "unreadable-file", backup: "/data/settings-broken-1.json" },
			{ type: "unreadable-file", backup: "/data/repos-broken-1.json" },
		]);
	});

	test("a gate that cannot stop is reported, and stop still waits for the others", async () => {
		const { core, gates, events } = coreWith([repo("me/app"), repo("me/site")]);
		await core.start();
		gates.failNext("stop", new GateError("The watchdog did not answer"));

		await core.stop();

		expect(gates.running).toEqual(new Set(["me/app"]));
		expect(events).toContainEqual({
			type: "error",
			message: "The gate of me/app could not stop: The watchdog did not answer",
		});
	});

	test("a stop made while core starts leaves no gate running, and starts nothing more", async () => {
		const { core, gates } = coreWith([repo("me/app"), repo("me/site")]);

		const started = core.start();
		await core.stop();
		await started;

		expect(gates.running).toEqual(new Set());
		expect(gates.calls).toEqual([]);
	});

	test("a stop made while a gate registers waits for that step to end, and registers no other gate", async () => {
		const gates = new SlowGates();
		const { core } = coreWith([repo("me/app"), repo("me/site")], {}, gates);
		const started = core.start();
		await gates.adding;

		let stopped = false;
		const stopping = core.stop().then(() => (stopped = true));
		await settled();
		expect(stopped).toBe(false);

		gates.finishAdding();
		await Promise.all([stopping, started]);

		expect(gates.calls.map(({ method, args }) => [method, ...args])).toEqual([
			["stopLeftovers"],
			["install", RUNNER_VERSION],
			["add", "me/app"],
		]);
		expect(gates.running).toEqual(new Set());
	});
});
