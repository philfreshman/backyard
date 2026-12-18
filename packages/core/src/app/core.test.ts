import { describe, expect, test } from "vite-plus/test";
import { FakeClock } from "../adapters/clock/fake.ts";
import { FakeContainerEngine } from "../adapters/docker/fake.ts";
import { FakeGates } from "../adapters/gates/fake.ts";
import { GateError, RUNNER_VERSION } from "../adapters/gates/gates.ts";
import { FakeGitHub } from "../adapters/github/fake.ts";
import { GitHubError } from "../adapters/github/github.ts";
import { FakeKeepAwake } from "../adapters/keep-awake/fake.ts";
import {
	type LoginItem,
	memoryLoginItem,
} from "../adapters/login-item/login-item.ts";
import {
	FakeJobFolders,
	FakeJobLogs,
	MemoryStore,
	MemoryTokens,
} from "../adapters/storage/fake.ts";
import { SqliteHistory } from "../adapters/storage/history.ts";
import type { RepoList } from "../adapters/storage/repo-list.ts";
import type { Store } from "../adapters/storage/store.ts";
import { jobListSchema, statusSchema } from "../rules/messages.ts";
import { type Settings, settingsSchema } from "../rules/settings.ts";
import { CoreError } from "./core-error.ts";
import { Core, type CoreEvent } from "./core.ts";

function repo(name: string, paused = false) {
	return { name, paused, dockerAccess: false };
}

const defaultSettings = settingsSchema.parse({});
const drainOff = settingsSchema.parse({ app: { drainOnQuit: false } });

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

/**
 * GitHub that takes a moment to cancel a run, as GitHub does: the run stays
 * as it was until the test calls `finishCancelling`.
 */
class SlowCancelGitHub extends FakeGitHub {
	/** The runs asked to be cancelled and not cancelled yet, with their repo. */
	readonly cancelling = new Map<number, string>();
	/** How often a cancel was asked for. */
	cancelsAsked = 0;

	override async cancelRun(repoName: string, runId: number): Promise<void> {
		this.cancelsAsked += 1;
		this.cancelling.set(runId, repoName);
	}

	async finishCancelling(): Promise<void> {
		for (const [runId, repoName] of this.cancelling) {
			await super.cancelRun(repoName, runId);
		}
		this.cancelling.clear();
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
	tokens: MemoryTokens;
	loginItem: LoginItem;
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
		tokens: new MemoryTokens({ runnerStatus: "status-token" }),
		loginItem: memoryLoginItem(),
		keepAwake: new FakeKeepAwake(),
		quitApp: () => undefined,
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
		const { core, gates, clock, polls } = coreWith(
			[repo("me/app"), repo("me/site")],
			// Draining polls once more; that is no round.
			{ settings: new MemoryStore(drainOff) },
		);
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

describe("Core quitting with drain on quit", () => {
	test("cancels and re-runs the run of each job waiting for the Mac, and records the jobs as drained", async () => {
		const { core, github, history, clock } = coreWith([repo("me/app")]);
		await core.start();
		await until(() => clock.sleeping === 1);
		github.queueJob(pushJob(1, "2026-12-01T09:58:00Z"));
		github.queueJob(pushJob(2, "2026-12-01T09:59:00Z"));

		await core.stop();

		// The fake re-runs a run only once it has completed, as GitHub does.
		expect(github.calls).toEqual(
			expect.arrayContaining([
				{ method: "cancelRun", args: ["me/app", 101] },
				{ method: "cancelRun", args: ["me/app", 102] },
			]),
		);
		for (const run of [101, 102]) {
			expect(github.runs.get(run)).toMatchObject({
				status: "queued",
				conclusion: null,
			});
		}
		expect(history.list().entries).toEqual([
			expect.objectContaining({
				jobId: 2,
				place: "github",
				githubReason: "drained",
				result: "cancelled",
			}),
			expect.objectContaining({
				jobId: 1,
				place: "github",
				githubReason: "drained",
				result: "cancelled",
			}),
		]);
	});
	test("cancels and re-runs a run with two waiting jobs once, and records both jobs", async () => {
		const { core, github, history, clock } = coreWith([repo("me/app")]);
		await core.start();
		await until(() => clock.sleeping === 1);
		github.queueJob(pushJob(1, "2026-12-01T09:58:00Z"));
		github.queueJob({ ...pushJob(2, "2026-12-01T09:58:00Z"), runId: 101 });

		await core.stop();

		const methods = github.calls.map(({ method }) => method);
		expect(methods.filter((method) => method === "cancelRun")).toHaveLength(1);
		expect(methods.filter((method) => method === "rerunRun")).toHaveLength(1);
		expect(history.list().total).toBe(2);
	});

	test("drains the jobs of a paused repo too, and those the last poll saw when GitHub cannot be polled again", async () => {
		const engine = new FakeContainerEngine();
		engine.goAway();
		const github = new FakeGitHub();
		github.queueJob(pushJob(1, "2026-12-01T09:58:00Z"));
		github.queueJob({
			...pushJob(2, "2026-12-01T09:58:00Z"),
			repo: "me/paused",
			runUrl: "https://github.com/me/paused/actions/runs/102",
		});
		const { core, clock } = coreWith(
			[repo("me/app"), repo("me/paused", true)],
			{ engine, github },
		);
		await core.start();
		await until(() => clock.sleeping === 1);
		github.failNext("poll", new GitHubError("GitHub could not be reached", 0));

		await core.stop();

		for (const run of [101, 102]) {
			expect(github.runs.get(run)?.status).toBe("queued");
		}
		expect(github.calls).toEqual(
			expect.arrayContaining([
				{ method: "cancelRun", args: ["me/app", 101] },
				{ method: "cancelRun", args: ["me/paused", 102] },
			]),
		);
	});

	test("re-runs only once every gate is offline, so the re-run's pick job finds the Mac offline", async () => {
		const gates = new FakeGates();
		const github = new FakeGitHub();
		const gatesAtRerun: number[] = [];
		const rerun = github.rerunRun.bind(github);
		github.rerunRun = (repoName, runId) => {
			gatesAtRerun.push(gates.running.size);
			return rerun(repoName, runId);
		};
		const { core, clock } = coreWith([repo("me/app"), repo("me/site")], {
			gates,
			github,
		});
		await core.start();
		await until(() => gates.running.size === 2 && clock.sleeping === 1);
		github.queueJob(pushJob(1, "2026-12-01T09:58:00Z"));

		await core.stop();

		expect(gatesAtRerun).toEqual([0]);
	});

	test("re-runs a run once GitHub has finished cancelling it, which takes a moment", async () => {
		const github = new SlowCancelGitHub();
		const { core, clock } = coreWith([repo("me/app")], { github });
		await core.start();
		await until(() => clock.sleeping === 1);
		github.queueJob(pushJob(1, "2026-12-01T09:58:00Z"));

		const stopped = core.stop();
		// The drain's time limit sleeps, and so does the wait for the cancel.
		await until(() => github.cancelling.size === 1 && clock.sleeping === 2);
		clock.advance(1_000);
		await until(() => clock.sleeping === 2);
		expect(github.calls.map(({ method }) => method)).not.toContain("rerunRun");

		await github.finishCancelling();
		clock.advance(1_000);
		await stopped;

		expect(github.runs.get(101)).toMatchObject({
			status: "queued",
			conclusion: null,
		});
		expect(github.calls.map(({ method }) => method)).toContain("rerunRun");
	});

	test("a run GitHub does not cancel is reported and left waiting, and the other runs are still drained", async () => {
		const { core, github, history, clock, events } = coreWith([repo("me/app")]);
		await core.start();
		await until(() => clock.sleeping === 1);
		github.queueJob(pushJob(1, "2026-12-01T09:58:00Z"));
		github.queueJob(pushJob(2, "2026-12-01T09:59:00Z"));
		github.failNext(
			"cancelRun",
			new GitHubError("GitHub could not be reached", 0),
		);

		await core.stop();

		expect(events).toContainEqual({
			type: "error",
			message:
				"The run https://github.com/me/app/actions/runs/101 could not be cancelled, so its jobs still wait for the Mac: GitHub could not be reached",
		});
		expect(history.list().entries.map(({ jobId }) => jobId)).toEqual([2]);
		expect(github.runs.get(102)?.status).toBe("queued");
	});

	test("a run that was cancelled but could not be re-run is reported, so I can re-run it by hand", async () => {
		const { core, github, history, clock, events } = coreWith([repo("me/app")]);
		await core.start();
		await until(() => clock.sleeping === 1);
		github.queueJob(pushJob(1, "2026-12-01T09:58:00Z"));
		github.failNext("rerunRun", new GitHubError("Server error", 502));

		await core.stop();

		expect(events).toContainEqual({
			type: "error",
			message:
				"The run https://github.com/me/app/actions/runs/101 was cancelled but could not be re-run; re-run it on GitHub: Server error",
		});
		expect(history.list().entries.map(({ jobId }) => jobId)).toEqual([1]);
	});

	test("gives up after 20 s on a run GitHub has not finished cancelling, and says to re-run it by hand", async () => {
		const github = new SlowCancelGitHub();
		const { core, gates, clock, events } = coreWith([repo("me/app")], {
			github,
		});
		await core.start();
		await until(() => clock.sleeping === 1);
		github.queueJob(pushJob(1, "2026-12-01T09:58:00Z"));

		const stopped = core.stop();
		await until(() => github.cancelling.size === 1 && clock.sleeping === 2);
		clock.advance(20_000);
		await stopped;

		expect(events).toContainEqual({
			type: "error",
			message:
				"GitHub had not finished cancelling the run https://github.com/me/app/actions/runs/101 within 20 s, so it was not re-run; re-run it on GitHub",
		});
		expect(gates.running).toEqual(new Set());
	});

	test("a GitHub call that does not answer holds the quit for at most 20 s", async () => {
		const github = new FakeGitHub();
		github.cancelRun = () => new Promise(() => {});
		const { core, clock, events } = coreWith([repo("me/app")], { github });
		await core.start();
		await until(() => clock.sleeping === 1);
		github.queueJob(pushJob(1, "2026-12-01T09:58:00Z"));

		const stopped = core.stop();
		await until(() => clock.sleeping === 1);
		clock.advance(20_000);
		await stopped;

		expect(events).toContainEqual({
			type: "error",
			message:
				"The run https://github.com/me/app/actions/runs/101 was not cancelled within 20 s, so its jobs may still wait for the Mac",
		});
	});

	test("a last poll that does not answer holds the quit for at most 20 s too", async () => {
		const github = new FakeGitHub();
		const { core, clock, events } = coreWith([repo("me/app")], { github });
		await core.start();
		await until(() => clock.sleeping === 1);
		github.poll = () => new Promise(() => {});

		const stopped = core.stop();
		await until(() => clock.sleeping === 1);
		clock.advance(20_000);
		await stopped;

		expect(events).toContainEqual({
			type: "error",
			message:
				"GitHub did not list the jobs waiting for the Mac within 20 s, so none were sent to GitHub; they wait for the Mac until the app is back",
		});
	});

	test("leaves a fork's waiting job alone: its run is neither cancelled nor re-run", async () => {
		const { core, github, history, clock } = coreWith([repo("me/app")]);
		await core.start();
		await until(() => clock.sleeping === 1);
		github.queueJob({
			...pushJob(1, "2026-12-01T09:58:00Z"),
			event: "pull_request",
			headRepository: "stranger/app",
		});

		await core.stop();

		const methods = github.calls.map(({ method }) => method);
		expect(methods).not.toContain("cancelRun");
		expect(methods).not.toContain("rerunRun");
		expect(history.list().total).toBe(0);
	});

	test("a second quit while draining waits for the same drain", async () => {
		const github = new SlowCancelGitHub();
		const { core, clock } = coreWith([repo("me/app")], { github });
		await core.start();
		await until(() => clock.sleeping === 1);
		github.queueJob(pushJob(1, "2026-12-01T09:58:00Z"));

		const first = core.stop();
		await until(() => github.cancelling.size === 1 && clock.sleeping === 2);
		const second = core.stop();
		// Time for a second drain to ask for a cancel too, were there one.
		await new Promise((resolve) => setTimeout(resolve, 20));
		await github.finishCancelling();
		clock.advance(1_000);
		await Promise.all([first, second]);

		expect(github.cancelsAsked).toBe(1);
	});

	test("with drain on quit off, leaves the jobs waiting for the Mac alone", async () => {
		const { core, github, history, clock } = coreWith([repo("me/app")], {
			settings: new MemoryStore(drainOff),
		});
		await core.start();
		await until(() => clock.sleeping === 1);
		github.queueJob(pushJob(1, "2026-12-01T09:58:00Z"));

		await core.stop();

		expect((await github.poll("me/app")).queued).toHaveLength(1);
		expect(history.list().total).toBe(0);
	});
});

describe("Core changes while it runs", () => {
	test("pause takes every gate offline, and resume brings them back", async () => {
		const { core, gates } = coreWith([repo("me/app"), repo("me/site")]);
		await core.start();
		await until(() => gates.running.size === 2);

		await core.pause();
		expect(gates.running).toEqual(new Set());

		await core.resume();
		expect(gates.running).toEqual(new Set(["me/app", "me/site"]));
	});

	test("a change before core runs, after it failed to start or once it stops is refused", async () => {
		const gates = new FakeGates();
		gates.failNext("install", new GateError("The download failed"));
		const { core } = coreWith([repo("me/app")], { gates });

		await expect(core.pause()).rejects.toEqual(
			new CoreError("not-running", "Backyard is still starting"),
		);
		await expect(core.start()).rejects.toThrow("The download failed");
		await expect(core.pause()).rejects.toEqual(
			new CoreError(
				"not-running",
				"Backyard could not start: The download failed",
			),
		);
		await core.stop();
		await expect(core.resume()).rejects.toEqual(
			new CoreError("not-running", "Backyard is quitting"),
		);
	});

	test("pause and resume of one repo keep its state in the repo list and change only its gate", async () => {
		const repos = new MemoryStore<RepoList>({
			repos: [repo("me/app"), repo("me/site")],
		});
		const { core, gates } = coreWith([], { repos });
		await core.start();
		await until(() => gates.running.size === 2);

		await core.pause("me/app");
		expect(gates.running).toEqual(new Set(["me/site"]));
		expect(repos.value.repos).toEqual([repo("me/app", true), repo("me/site")]);

		await core.resume("me/app");
		expect(gates.running).toEqual(new Set(["me/app", "me/site"]));
		expect(repos.value.repos).toEqual([repo("me/app"), repo("me/site")]);
	});

	test("a change to a repo Backyard does not serve is refused", async () => {
		const { core } = coreWith([repo("me/app")]);
		await core.start();

		await expect(core.pause("me/other")).rejects.toEqual(
			new CoreError("unknown-repo", "Backyard does not serve me/other"),
		);
		await expect(core.setDockerAccess("me/other", true)).rejects.toEqual(
			new CoreError("unknown-repo", "Backyard does not serve me/other"),
		);
	});

	test("setDockerAccess keeps it in the repo list, and the repo's jobs from then on get their own Docker", async () => {
		const repos = new MemoryStore<RepoList>({ repos: [repo("me/app")] });
		const { core, engine, github, clock } = coreWith([], { repos });
		await core.start();

		await core.setDockerAccess("Me/App", true);

		expect(repos.value.repos).toEqual([
			{ name: "me/app", paused: false, dockerAccess: true },
		]);
		github.queueJob(pushJob(1, "2026-12-01T09:58:00Z"));
		await until(() => clock.sleeping === 1);
		clock.advance(2_000);
		await until(() => engine.jobs.size === 1);
		expect([...engine.jobs.values()][0]?.spec.dockerAccess).toBe(true);
	});

	test("clearCache clears the cache of a repo it serves, named in any case, and refuses a repo it does not serve", async () => {
		const { core, engine } = coreWith([repo("me/app")]);
		await core.start();

		await core.clearCache("Me/App");

		expect(engine.calls).toContainEqual({
			method: "clearCache",
			args: ["me/app"],
		});
		await expect(core.clearCache("me/other")).rejects.toMatchObject({
			code: "unknown-repo",
		});
	});

	test("clearCache refuses while a job of the repo runs, and says when it can", async () => {
		const github = new FakeGitHub();
		const { core, engine, clock } = coreWith([repo("me/app")], { github });
		github.queueJob(pushJob(1, "2026-12-01T09:58:00Z"));
		await core.start();
		await until(() => clock.sleeping === 1);
		clock.advance(2_000);
		await until(() => engine.jobs.size === 1);

		await expect(core.clearCache("me/app")).rejects.toEqual(
			new CoreError(
				"cache-in-use",
				"A job of me/app uses its cache: clear it once the job is done",
			),
		);
	});

	test("changeSettings keeps the settings not named, saves them and polls at the new interval", async () => {
		const settings = new MemoryStore(defaultSettings);
		const { core, clock, polls } = coreWith([repo("me/app")], { settings });
		await core.start();
		await until(() => clock.sleeping === 1);

		const changed = await core.changeSettings({
			capacity: { maxParallelJobs: 1 },
			github: { pollSeconds: 5 },
		});

		const expected = settingsSchema.parse({
			capacity: { maxParallelJobs: 1 },
			github: { pollSeconds: 5 },
		});
		expect(changed).toEqual(expected);
		expect(settings.value).toEqual(expected);
		clock.advance(2_000);
		await until(() => polls() === 2 && clock.sleeping === 1);
		expect(clock.nextWakeAt).toEqual(new Date("2026-12-01T10:00:07Z"));
	});

	test("changeSettings to fewer parallel jobs while a job runs takes the gates offline at once, and the job goes on", async () => {
		const github = new FakeGitHub();
		const { core, engine, gates, clock } = coreWith([repo("me/app")], {
			github,
		});
		github.queueJob(pushJob(1, "2026-12-01T09:58:00Z"));
		await core.start();
		await until(() => clock.sleeping === 1);
		clock.advance(2_000);
		await until(() => engine.jobs.size === 1);
		expect(gates.running).toEqual(new Set(["me/app"]));

		await core.changeSettings({ capacity: { maxParallelJobs: 1 } });

		expect(gates.running).toEqual(new Set());
		expect([...engine.jobs.values()][0]?.exitCode).toBeUndefined();
		expect(engine.calls.map(({ method }) => method)).not.toContain("stopJob");

		await core.changeSettings({ capacity: { maxParallelJobs: 2 } });

		expect(gates.running).toEqual(new Set(["me/app"]));
	});

	test("changeSettings refuses settings that do not fit together, and keeps the stored ones", async () => {
		const settings = new MemoryStore(defaultSettings);
		const { core } = coreWith([], { settings });
		await core.start();

		await expect(
			core.changeSettings({
				capacity: { whenFull: "queue", maxTotalJobs: 2 },
			}),
		).rejects.toEqual(
			new CoreError(
				"invalid-settings",
				"capacity.maxTotalJobs: Max total jobs must be at least max parallel jobs",
			),
		);
		expect(settings.value).toEqual(defaultSettings);
	});

	test("addRepo sets the repo's RUNNER_STATUS_TOKEN, registers its gate, keeps it in the repo list and brings its gate online", async () => {
		const repos = new MemoryStore<RepoList>({ repos: [repo("me/app")] });
		const { core, gates, github } = coreWith([], { repos });
		await core.start();
		await until(() => gates.running.size === 1);

		const added = await core.addRepo("me/new", { dockerAccess: true });

		expect(added).toEqual({
			name: "me/new",
			paused: false,
			dockerAccess: true,
		});
		expect(github.secrets.get("me/new")).toBe("status-token");
		expect(repos.value.repos).toEqual([repo("me/app"), added]);
		expect(gates.running).toEqual(new Set(["me/app", "me/new"]));
	});

	test("addRepo refuses a repo Backyard serves already", async () => {
		const { core, github } = coreWith([repo("me/app")]);
		await core.start();

		await expect(
			core.addRepo("me/app", { dockerAccess: false }),
		).rejects.toEqual(
			new CoreError("repo-exists", "Backyard serves me/app already"),
		);
		expect(github.secrets.size).toBe(0);
	});

	test("repo names are the same in any case, as on GitHub", async () => {
		const repos = new MemoryStore<RepoList>({ repos: [repo("me/app")] });
		const { core, gates } = coreWith([], { repos });
		await core.start();

		await expect(
			core.addRepo("Me/App", { dockerAccess: false }),
		).rejects.toEqual(
			new CoreError("repo-exists", "Backyard serves Me/App already"),
		);
		await core.pause("ME/APP");
		expect(repos.value.repos).toEqual([repo("me/app", true)]);
		await core.removeRepo("Me/app");
		expect(repos.value.repos).toEqual([]);
		expect(gates.added).toEqual(new Set());
	});

	test("addRepo needs the RUNNER_STATUS_TOKEN value first, and changes nothing without it", async () => {
		const repos = new MemoryStore<RepoList>({ repos: [] });
		const { core, github, gates } = coreWith([], {
			repos,
			tokens: new MemoryTokens(),
		});
		await core.start();

		await expect(
			core.addRepo("me/new", { dockerAccess: false }),
		).rejects.toEqual(
			new CoreError(
				"no-runner-status-token",
				"Give Backyard the RUNNER_STATUS_TOKEN value first: it sets it as a secret in every repo it serves",
			),
		);
		expect(github.secrets.size).toBe(0);
		expect(gates.added.size).toBe(0);
		expect(repos.value.repos).toEqual([]);
	});

	test("addRepo whose gate cannot be registered leaves the repo list as it was", async () => {
		const repos = new MemoryStore<RepoList>({ repos: [] });
		const gates = new FakeGates();
		const { core } = coreWith([], { repos, gates });
		await core.start();
		gates.failNext("add", new GateError("GitHub refused the registration"));

		await expect(
			core.addRepo("me/new", { dockerAccess: false }),
		).rejects.toThrow("GitHub refused the registration");
		expect(repos.value.repos).toEqual([]);
	});

	test("addRepo removes the gate it registered when the repo list cannot be saved", async () => {
		const repos = new MemoryStore<RepoList>({ repos: [] });
		repos.save = () => Promise.reject(new Error("The disk is full"));
		const { core, gates } = coreWith([], { repos });
		await core.start();

		await expect(
			core.addRepo("me/new", { dockerAccess: false }),
		).rejects.toThrow("The disk is full");
		expect(gates.added).toEqual(new Set());
	});

	test("removeRepo removes the repo's gate and its registration, and takes it off the repo list", async () => {
		const repos = new MemoryStore<RepoList>({
			repos: [repo("me/app"), repo("me/site")],
		});
		const { core, gates, github } = coreWith([], { repos });
		await core.start();
		await until(() => gates.running.size === 2);

		await core.removeRepo("me/site");

		expect(gates.added).toEqual(new Set(["me/app"]));
		expect(gates.running).toEqual(new Set(["me/app"]));
		expect(repos.value.repos).toEqual([repo("me/app")]);
		expect(github.calls).toContainEqual({
			method: "forget",
			args: ["me/site"],
		});
	});

	test("removeRepo whose gate cannot be removed keeps the repo, so it can be tried again", async () => {
		const repos = new MemoryStore<RepoList>({ repos: [repo("me/app")] });
		const gates = new FakeGates();
		const { core } = coreWith([], { repos, gates });
		await core.start();
		await until(() => gates.running.size === 1);
		gates.failNext("remove", new GateError("GitHub refused the remove token"));

		await expect(core.removeRepo("me/app")).rejects.toThrow(
			"GitHub refused the remove token",
		);
		expect(repos.value.repos).toEqual([repo("me/app")]);
		expect(gates.running).toEqual(new Set(["me/app"]));
	});

	test("removeRepo whose repo list cannot be saved keeps serving the repo, gate included, so it can be tried again", async () => {
		const repos = new MemoryStore<RepoList>({ repos: [repo("me/app")] });
		const { core, gates } = coreWith([], { repos });
		await core.start();
		await until(() => gates.running.size === 1);
		const save = repos.save.bind(repos);
		repos.save = () => Promise.reject(new Error("The disk is full"));

		await expect(core.removeRepo("me/app")).rejects.toThrow("The disk is full");
		expect(gates.added).toEqual(new Set(["me/app"]));
		expect(gates.running).toEqual(new Set(["me/app"]));

		repos.save = save;
		await core.removeRepo("me/app");
		expect(repos.value.repos).toEqual([]);
		expect(gates.added).toEqual(new Set());
	});

	test("removeRepo refuses a repo Backyard does not serve", async () => {
		const { core } = coreWith([repo("me/app")]);
		await core.start();

		await expect(core.removeRepo("me/other")).rejects.toEqual(
			new CoreError("unknown-repo", "Backyard does not serve me/other"),
		);
	});

	test("setToken keeps the app's token", async () => {
		const tokens = new MemoryTokens();
		const { core } = coreWith([], { tokens });
		await core.start();

		await expect(core.setToken("app", "app-token")).resolves.toEqual({
			failedRepos: [],
		});
		expect(tokens.tokens.get("app")).toBe("app-token");
	});

	test("setToken of RUNNER_STATUS_TOKEN keeps it and sets it in every repo, and names the repos where that failed", async () => {
		const tokens = new MemoryTokens();
		const github = new FakeGitHub();
		const { core } = coreWith([repo("me/app"), repo("me/site")], {
			tokens,
			github,
		});
		await core.start();
		github.failNext(
			"setRunnerStatusToken",
			new GitHubError("PUT /repos/me/app/actions/secrets: 403 Forbidden", 403),
		);

		const answer = await core.setToken("runnerStatus", "new-status-token");

		expect(tokens.tokens.get("runnerStatus")).toBe("new-status-token");
		expect(github.secrets.get("me/site")).toBe("new-status-token");
		expect(answer).toEqual({
			failedRepos: [
				{
					repo: "me/app",
					message: "PUT /repos/me/app/actions/secrets: 403 Forbidden",
				},
			],
		});
	});

	test("setToken of RUNNER_STATUS_TOKEN keeps, for each repo, why it could not be set there, until it is", async () => {
		const repos = new MemoryStore<RepoList>({
			repos: [repo("me/app"), repo("me/site")],
		});
		const github = new FakeGitHub();
		const { core } = coreWith([], { repos, github });
		await core.start();
		github.failNext(
			"setRunnerStatusToken",
			new GitHubError("PUT /repos/me/app/actions/secrets: 403 Forbidden", 403),
		);

		await core.setToken("runnerStatus", "new-status-token");

		const failed = {
			...repo("me/app"),
			runnerStatusTokenError:
				"PUT /repos/me/app/actions/secrets: 403 Forbidden",
		};
		expect(repos.value.repos).toEqual([failed, repo("me/site")]);
		expect(core.status().repos).toMatchObject([failed, repo("me/site")]);

		await core.setToken("runnerStatus", "newer-status-token");

		expect(repos.value.repos).toEqual([repo("me/app"), repo("me/site")]);
	});

	test("a stop made during a change waits for it, and leaves no gate running", async () => {
		const github = new FakeGitHub();
		let release = () => {};
		const held = new Promise<void>((resolve) => (release = resolve));
		const setSecret = github.setRunnerStatusToken.bind(github);
		let asked = false;
		github.setRunnerStatusToken = async (repoName, value) => {
			asked = true;
			await held;
			return setSecret(repoName, value);
		};
		const repos = new MemoryStore<RepoList>({ repos: [] });
		const { core, gates } = coreWith([], { github, repos });
		await core.start();

		const adding = core.addRepo("me/new", { dockerAccess: false });
		await until(() => asked);
		let stopped = false;
		const stopping = core.stop().then(() => (stopped = true));
		await new Promise((resolve) => setTimeout(resolve, 10));
		expect(stopped).toBe(false);

		release();
		await Promise.all([adding, stopping]);
		expect(repos.value.repos).toEqual([repo("me/new")]);
		expect(gates.running).toEqual(new Set());
	});
});

describe("Core status", () => {
	test("before it runs, status says it is starting", () => {
		const { core } = coreWith([repo("me/app")]);

		expect(core.status()).toMatchObject({ state: "starting", repos: [] });
	});

	test("status names the state, Docker and its images, the capacity in use and each repo with its gate", async () => {
		const { core, gates, engine } = coreWith([
			repo("me/app"),
			repo("me/site", true),
		]);
		await core.start();
		await until(() => gates.running.size === 1);

		expect(core.status()).toEqual({
			state: "running",
			paused: false,
			dockerReady: true,
			load: { running: 0, waiting: 0 },
			settings: defaultSettings,
			startAtLogin: false,
			images: engine.images,
			repos: [
				{ ...repo("me/app"), gate: "online" },
				{ ...repo("me/site", true), gate: "offline" },
			],
			runnerUpdate: null,
		});
	});

	test("status names a newer runner and the gates' deadline, 30 days after the first newer release", async () => {
		const github = new FakeGitHub();
		github.releases = [
			{
				version: newerRunner(2),
				publishedAt: new Date("2026-11-28T10:00:00Z"),
			},
			{
				version: newerRunner(1),
				publishedAt: new Date("2026-11-20T10:00:00Z"),
			},
			{
				version: RUNNER_VERSION,
				publishedAt: new Date("2026-11-01T10:00:00Z"),
			},
		];
		const { core, clock } = coreWith([repo("me/app")], { github });

		await core.start();
		await until(() => clock.sleeping === 1);

		expect(core.status().runnerUpdate).toEqual({
			pinned: RUNNER_VERSION,
			latest: newerRunner(2),
			deadline: new Date("2026-12-20T10:00:00Z"),
		});
	});

	test("asks for the runner's releases once every 12 hours, not every round", async () => {
		const github = new FakeGitHub();
		const { core, clock, polls } = coreWith([repo("me/app")], { github });
		const checks = () =>
			github.calls.filter(({ method }) => method === "runnerReleases").length;
		await core.start();
		await until(() => clock.sleeping === 1);
		expect(checks()).toBe(1);
		expect(core.status().runnerUpdate).toBeNull();

		clock.advance(2_000);
		await until(() => polls() === 2 && clock.sleeping === 1);
		expect(checks()).toBe(1);

		github.releases = [
			{
				version: newerRunner(1),
				publishedAt: new Date("2026-12-01T09:00:00Z"),
			},
		];
		clock.advance(12 * 60 * 60 * 1000);
		await until(() => checks() === 2);
		await until(() => core.status().runnerUpdate !== null);
	});

	test("a failed check is reported, keeps what the last one found and is tried again an hour later", async () => {
		const github = new FakeGitHub();
		github.failNext("runnerReleases", new GitHubError("Bad credentials", 401));
		const { core, clock, events, polls } = coreWith([repo("me/app")], {
			github,
		});
		const checks = () =>
			github.calls.filter(({ method }) => method === "runnerReleases").length;
		await core.start();
		await until(() => clock.sleeping === 1);

		expect(events).toContainEqual({
			type: "error",
			message: "Could not check for a newer runner: Bad credentials",
		});
		clock.advance(30 * 60 * 1000);
		await until(() => polls() === 2 && clock.sleeping === 1);
		expect(checks()).toBe(1);
		clock.advance(30 * 60 * 1000);
		await until(() => checks() === 2);
	});

	test("asks nothing about the runner once core stops, so a quit never waits for it", async () => {
		const github = new FakeGitHub();
		const { core } = coreWith([repo("me/app")], { github });

		await core.start();
		await core.stop();

		expect(github.calls.map(({ method }) => method)).not.toContain(
			"runnerReleases",
		);
	});

	test("asks nothing about the runner while the API budget is spent", async () => {
		const github = new FakeGitHub();
		github.budget = {
			limit: 5000,
			remaining: 0,
			resetAt: new Date("2026-12-01T11:00:00Z"),
		};
		const { core, clock } = coreWith([repo("me/app")], { github });

		await core.start();
		await until(() => clock.sleeping === 1);

		expect(github.calls.map(({ method }) => method)).not.toContain(
			"runnerReleases",
		);
	});

	test("names no runner update once the last repo is removed", async () => {
		const github = new FakeGitHub();
		github.releases = [
			{
				version: newerRunner(1),
				publishedAt: new Date("2026-11-28T10:00:00Z"),
			},
		];
		const { core, clock } = coreWith([repo("me/app")], { github });
		await core.start();
		await until(() => clock.sleeping === 1);
		expect(core.status().runnerUpdate).not.toBeNull();

		await core.removeRepo("me/app");

		expect(core.status().runnerUpdate).toBeNull();
	});

	test("asks nothing about the runner while Backyard serves no repo", async () => {
		const github = new FakeGitHub();
		const { core, clock } = coreWith([], { github });

		await core.start();
		await until(() => clock.sleeping === 1);

		expect(github.calls.map(({ method }) => method)).not.toContain(
			"runnerReleases",
		);
	});

	test("start at login is the app's login item, which a change turns on and off, even while core starts", () => {
		const loginItem = memoryLoginItem();
		const { core } = coreWith([], { loginItem });

		core.setStartAtLogin(true);

		expect(loginItem.isOn()).toBe(true);
		expect(core.status().startAtLogin).toBe(true);

		loginItem.turn(false);

		expect(core.status().startAtLogin).toBe(false);
	});

	test("status of a core that could not start says why", async () => {
		const gates = new FakeGates();
		gates.failNext("install", new GateError("The download failed"));
		const { core } = coreWith([], { gates });
		await core.start().catch(() => undefined);

		expect(core.status()).toMatchObject({
			state: "failed",
			error: "The download failed",
		});
	});

	test("the status and the job list read back the same from JSON, dates included", async () => {
		const github = new FakeGitHub();
		const { core, engine, clock } = coreWith([repo("me/app")], { github });
		github.queueJob(pushJob(1, "2026-12-01T09:58:00Z"));
		await core.start();
		await until(() => engine.jobs.size === 1);
		const [container = ""] = engine.jobs.keys();
		github.startJob(1, container);
		github.setSteps(1, [setUpStep, testStep]);
		clock.advance(2_000);
		await until(() => core.jobs().running[0]?.steps.length === 2);

		const viaJson = (value: unknown) => JSON.parse(JSON.stringify(value));
		expect(statusSchema.parse(viaJson(core.status()))).toEqual(core.status());
		expect(jobListSchema.parse(viaJson(core.jobs()))).toEqual(core.jobs());
	});

	test("jobs lists the job containers with the job each took, and the jobs waiting for the Mac", async () => {
		const github = new FakeGitHub();
		const { core, engine, clock } = coreWith([repo("me/app")], {
			github,
			settings: new MemoryStore(
				settingsSchema.parse({ capacity: { maxParallelJobs: 1 } }),
			),
		});
		github.queueJob(pushJob(1, "2026-12-01T09:58:00Z"));
		github.queueJob(pushJob(2, "2026-12-01T09:59:00Z"));
		await core.start();
		await until(() => engine.jobs.size === 1);
		const [container = ""] = engine.jobs.keys();
		github.startJob(1, container);
		clock.advance(2_000);
		await until(() => core.jobs().running[0]?.job !== undefined);

		expect(core.jobs()).toEqual({
			running: [
				{
					container,
					repo: "me/app",
					since: new Date("2026-12-01T10:00:00Z"),
					job: pushJob(1, "2026-12-01T09:58:00Z"),
					steps: [],
				},
			],
			waiting: [pushJob(2, "2026-12-01T09:59:00Z")],
		});
	});

	test("jobs lists a running job's steps as the latest poll showed them", async () => {
		const github = new FakeGitHub();
		const { core, engine, clock } = coreWith([repo("me/app")], { github });
		github.queueJob(pushJob(1, "2026-12-01T09:58:00Z"));
		await core.start();
		await until(() => engine.jobs.size === 1);
		const [container = ""] = engine.jobs.keys();
		github.startJob(1, container);
		github.setSteps(1, [setUpStep]);
		clock.advance(2_000);
		await until(() => core.jobs().running[0]?.steps.length === 1);

		github.setSteps(1, [setUpStep, testStep]);
		clock.advance(2_000);
		await until(() => core.jobs().running[0]?.steps.length === 2);

		expect(core.jobs().running[0]?.steps).toEqual([setUpStep, testStep]);
	});

	test("jobs leaves out of the waiting the jobs of paused repos and the jobs a runner was started for, as the load does", async () => {
		const github = new FakeGitHub();
		const { core, engine } = coreWith(
			[repo("me/app"), repo("me/paused", true)],
			{ github },
		);
		github.queueJob(pushJob(1, "2026-12-01T09:58:00Z"));
		github.queueJob({
			...pushJob(2, "2026-12-01T09:59:00Z"),
			repo: "me/paused",
		});
		await core.start();
		await until(() => engine.jobs.size === 1);

		expect(core.jobs().waiting).toEqual([]);
		expect(core.status().load).toEqual({ running: 1, waiting: 0 });
	});
});

/** A step that has ended, and one that runs. */
const setUpStep = {
	number: 1,
	name: "Set up job",
	status: "completed",
	conclusion: "success",
	startedAt: new Date("2026-12-01T10:00:03Z"),
	completedAt: new Date("2026-12-01T10:00:05Z"),
};
const testStep = {
	number: 2,
	name: "Run tests",
	status: "in_progress",
	conclusion: null,
	startedAt: new Date("2026-12-01T10:00:05Z"),
	completedAt: null,
};

/** A runner version `steps` minor versions newer than the pinned one. */
function newerRunner(steps: number): string {
	const [major = 0, minor = 0] = RUNNER_VERSION.split(".").map(Number);
	return `${major}.${minor + steps}.0`;
}

/** A queued job of a push to me/app. */
function pushJob(id: number, queuedAt: string) {
	return {
		id,
		repo: "me/app",
		queuedAt: new Date(queuedAt),
		name: `test ${id}`,
		runId: 100 + id,
		workflowName: "CI",
		headBranch: "main",
		event: "push",
		headRepository: "me/app",
		runUrl: `https://github.com/me/app/actions/runs/${100 + id}`,
	};
}
