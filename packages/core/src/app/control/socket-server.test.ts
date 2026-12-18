import { spawn } from "node:child_process";
import { chmod, mkdir, mkdtemp, rm, stat, writeFile } from "node:fs/promises";
import { connect, createServer, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, test } from "vite-plus/test";
import { FakeClock } from "../../adapters/clock/fake.ts";
import { FakeContainerEngine } from "../../adapters/docker/fake.ts";
import { FakeGates } from "../../adapters/gates/fake.ts";
import { FakeGitHub } from "../../adapters/github/fake.ts";
import { GitHubError } from "../../adapters/github/github.ts";
import { FakeKeepAwake } from "../../adapters/keep-awake/fake.ts";
import { memoryLoginItem } from "../../adapters/login-item/login-item.ts";
import {
	FakeJobFolders,
	FakeJobLogs,
	MemoryStore,
	MemoryTokens,
} from "../../adapters/storage/fake.ts";
import {
	type NewHistoryEntry,
	SqliteHistory,
} from "../../adapters/storage/history.ts";
import type { RepoList } from "../../adapters/storage/repo-list.ts";
import { answerSchema, eventLineSchema } from "../../rules/messages.ts";
import { settingsSchema } from "../../rules/settings.ts";
import { Core } from "../core.ts";
import {
	type ControlSocket,
	serveControlSocket,
	socketPath,
} from "./socket-server.ts";

let folder: string;
let path: string;
const open: Array<{ core: Core; socket: ControlSocket }> = [];

beforeEach(async () => {
	folder = await mkdtemp(join(tmpdir(), "backyard-socket-"));
	path = socketPath(folder);
});

afterEach(async () => {
	for (const { core, socket } of open.splice(0)) {
		await socket.close();
		await core.stop();
	}
	await rm(folder, { recursive: true, force: true });
});

/** A running core on fakes, served on the socket in the test's folder. */
async function serve(repos: RepoList["repos"] = [], idleMs?: number) {
	const fakes = {
		settings: new MemoryStore(settingsSchema.parse({})),
		repos: new MemoryStore<RepoList>({ repos }),
		tokens: new MemoryTokens({ runnerStatus: "status-token" }),
		gates: new FakeGates(),
		github: new FakeGitHub(),
		engine: new FakeContainerEngine(),
		history: new SqliteHistory(":memory:"),
		jobLogs: new FakeJobLogs(),
		jobFolders: new FakeJobFolders(),
		clock: new FakeClock(),
		loginItem: memoryLoginItem(),
		keepAwake: new FakeKeepAwake(),
		quits: { asked: 0 },
		quitApp: () => {
			fakes.quits.asked += 1;
		},
	};
	const core = new Core(fakes);
	await core.start();
	const socket = await serveControlSocket({ path, core, idleMs }).catch(
		async (error: unknown) => {
			await core.stop();
			throw error;
		},
	);
	open.push({ core, socket });
	return { core, socket, ...fakes };
}

/**
 * Sends `request` and answers every line the server wrote until it closed
 * the connection, each parsed as JSON.
 */
async function send(request: string | Buffer): Promise<unknown[]> {
	const client = connect(path);
	const chunks: Buffer[] = [];
	client.on("data", (chunk: Buffer) => chunks.push(chunk));
	const closed = new Promise<void>((resolve, reject) => {
		client.on("close", () => resolve());
		client.on("error", reject);
	});
	client.write(request);
	await closed;
	return Buffer.concat(chunks)
		.toString("utf8")
		.split("\n")
		.filter((line) => line !== "")
		.map((line) => JSON.parse(line));
}

/** Sends one message as a line of JSON, and answers the one answer line. */
async function ask(message: object): Promise<unknown> {
	const lines = await send(`${JSON.stringify(message)}\n`);
	expect(lines).toHaveLength(1);
	return lines[0];
}

/** Job `job` of me/app's CI, passed on the Mac at `finishedAt`, with `changes`. */
function finished(
	job: string,
	finishedAt: string,
	changes: Partial<NewHistoryEntry> = {},
): NewHistoryEntry {
	return {
		repo: "me/app",
		workflow: "CI",
		job,
		branch: "main",
		jobId: 1,
		runUrl: "https://github.com/me/app/actions/runs/1",
		place: "mac",
		result: "passed",
		finishedAt: new Date(finishedAt),
		waitedMs: 1000,
		durationMs: 60_000,
		...changes,
	};
}

describe("the control socket", () => {
	test("answers status", async () => {
		await serve([{ name: "me/app", paused: false, dockerAccess: false }]);

		const answer = answerSchema("status").parse(await ask({ type: "status" }));

		expect(answer).toMatchObject({
			ok: true,
			result: {
				state: "running",
				repos: [{ name: "me/app", paused: false, dockerAccess: false }],
			},
		});
	});
});

describe("the control socket carries each message to core", () => {
	test("list-jobs answers the job containers and the waiting jobs", async () => {
		await serve();

		const answer = answerSchema("list-jobs").parse(
			await ask({ type: "list-jobs" }),
		);

		expect(answer).toEqual({ ok: true, result: { running: [], waiting: [] } });
	});

	test("job-log answers the whole lines of a job's log from a byte on", async () => {
		const { jobLogs } = await serve();
		jobLogs.written.set("backyard-me-app-1", "first\nsecond\nthi");

		const answer = await ask({
			type: "job-log",
			container: "backyard-me-app-1",
			from: 6,
		});

		expect(answerSchema("job-log").parse(answer)).toEqual({
			ok: true,
			result: { lines: ["second"], next: 13 },
		});
	});

	test("job-log refuses a container name that is no plain file name", async () => {
		await serve();

		const answer = await ask({ type: "job-log", container: "../settings" });

		expect(answer).toMatchObject({
			ok: false,
			error: { code: "invalid-message" },
		});
	});

	test("list-history answers the newest finished jobs first, at most limit, and how many there are", async () => {
		const { history } = await serve();
		history.add(finished("lint", "2026-12-01T10:00:00Z"));
		history.add(finished("test", "2026-12-01T10:05:00Z"));
		history.add(finished("e2e", "2026-12-01T10:10:00Z"));

		const answer = answerSchema("list-history").parse(
			await ask({ type: "list-history", limit: 2 }),
		);

		expect(answer).toMatchObject({
			ok: true,
			result: { entries: [{ job: "e2e" }, { job: "test" }], total: 3 },
		});
	});

	test("list-history filters by repo, result and place, pages with offset, and counts the jobs that match", async () => {
		const { history } = await serve();
		history.add(finished("lint", "2026-12-01T10:00:00Z", { result: "failed" }));
		history.add(finished("test", "2026-12-01T10:05:00Z", { result: "failed" }));
		history.add(finished("e2e", "2026-12-01T10:10:00Z", { result: "failed" }));
		history.add(finished("unit", "2026-12-01T10:15:00Z"));
		history.add(
			finished("lint", "2026-12-01T10:20:00Z", {
				repo: "me/site",
				result: "failed",
			}),
		);
		history.add(
			finished("lint", "2026-12-01T10:25:00Z", {
				result: "failed",
				place: "github",
			}),
		);

		const answer = answerSchema("list-history").parse(
			await ask({
				type: "list-history",
				repo: "me/app",
				result: "failed",
				place: "mac",
				limit: 2,
				offset: 1,
			}),
		);

		expect(answer).toMatchObject({
			ok: true,
			result: { entries: [{ job: "test" }, { job: "lint" }], total: 3 },
		});
	});

	test("list-history pages after a job given by when it finished and its id", async () => {
		const { history } = await serve();
		history.add(finished("lint", "2026-12-01T10:00:00Z"));
		const test = history.add(finished("test", "2026-12-01T10:05:00Z"));
		history.add(finished("e2e", "2026-12-01T10:10:00Z"));

		const answer = answerSchema("list-history").parse(
			await ask({
				type: "list-history",
				after: { finishedAt: "2026-12-01T10:05:00.000Z", id: test.id },
			}),
		);

		expect(answer).toMatchObject({
			ok: true,
			result: { entries: [{ job: "lint" }], total: 3 },
		});
	});

	test("list-history names every repo the history holds jobs of, whatever the filters", async () => {
		const { history } = await serve();
		const ofRepo = (repo: string) =>
			finished("test", "2026-12-01T10:00:00Z", { repo });
		history.add(ofRepo("me/site"));
		history.add(ofRepo("me/app"));
		history.add(ofRepo("me/site"));

		const answer = answerSchema("list-history").parse(
			await ask({ type: "list-history", repo: "me/app" }),
		);

		expect(answer).toMatchObject({
			ok: true,
			result: { repos: ["me/app", "me/site"] },
		});
	});

	test("list-history finds the job whose log is a container's", async () => {
		const { history } = await serve();
		history.add(
			finished("test", "2026-12-01T10:00:00Z", {
				logPath: "/data/logs/backyard-me-app-1.log",
			}),
		);
		history.add(
			finished("lint", "2026-12-01T10:05:00Z", {
				logPath: "/data/logs/backyard-me-app-2.log",
			}),
		);

		const answer = answerSchema("list-history").parse(
			await ask({ type: "list-history", container: "backyard-me-app-1" }),
		);

		expect(answer).toMatchObject({
			ok: true,
			result: { entries: [{ job: "test" }], total: 1 },
		});
	});

	test("list-history refuses a filter it does not know, a result or place outside its list, and a page outside its bounds", async () => {
		await serve();

		for (const fields of [
			{ workflow: "CI" },
			{ result: "skipped" },
			{ place: "cloud" },
			{ limit: 0 },
			{ limit: 201 },
			{ offset: -1 },
			{ offset: 1.5 },
			{ container: "../settings" },
		]) {
			expect(await ask({ type: "list-history", ...fields })).toMatchObject({
				ok: false,
				error: { code: "invalid-message" },
			});
		}
	});

	test("cancel-run cancels a run of a repo Backyard serves on GitHub", async () => {
		const { github } = await serve([
			{ name: "me/app", paused: false, dockerAccess: false },
		]);

		const answer = await ask({
			type: "cancel-run",
			repo: "ME/app",
			runId: 101,
		});

		expect(answerSchema("cancel-run").parse(answer)).toEqual({
			ok: true,
			result: null,
		});
		expect(github.calls).toContainEqual({
			method: "cancelRun",
			args: ["me/app", 101],
		});
	});

	test("cancel-run refuses a run of a repo Backyard does not serve", async () => {
		const { github } = await serve();

		const answer = await ask({
			type: "cancel-run",
			repo: "me/other",
			runId: 101,
		});

		expect(answer).toMatchObject({
			ok: false,
			error: { code: "unknown-repo" },
		});
		expect(github.calls.map((call) => call.method)).not.toContain("cancelRun");
	});

	test("add-repo adds the repo with its secret and its gate", async () => {
		const { repos, github, gates } = await serve();

		const answer = await ask({ type: "add-repo", repo: "me/new" });

		expect(answerSchema("add-repo").parse(answer)).toEqual({
			ok: true,
			result: { name: "me/new", paused: false, dockerAccess: false },
		});
		expect(repos.value.repos).toEqual([
			{ name: "me/new", paused: false, dockerAccess: false },
		]);
		expect(github.secrets.get("me/new")).toBe("status-token");
		expect(gates.added).toEqual(new Set(["me/new"]));
	});

	test("remove-repo removes the repo and its gate", async () => {
		const { repos, gates } = await serve([
			{ name: "me/app", paused: false, dockerAccess: false },
		]);

		expect(await ask({ type: "remove-repo", repo: "me/app" })).toEqual({
			ok: true,
			result: null,
		});
		expect(repos.value.repos).toEqual([]);
		expect(gates.added).toEqual(new Set());
	});

	test("pause and resume, of one repo and of Backyard", async () => {
		const { repos, core } = await serve([
			{ name: "me/app", paused: false, dockerAccess: false },
		]);

		await ask({ type: "pause", repo: "me/app" });
		expect(repos.value.repos[0]?.paused).toBe(true);
		await ask({ type: "resume", repo: "me/app" });
		expect(repos.value.repos[0]?.paused).toBe(false);
		await ask({ type: "pause" });
		expect(core.status().paused).toBe(true);
		expect(await ask({ type: "resume" })).toEqual({ ok: true, result: null });
		expect(core.status().paused).toBe(false);
	});

	test("set-docker-access turns Docker access of a repo on and off", async () => {
		const { repos } = await serve([
			{ name: "me/app", paused: false, dockerAccess: false },
		]);

		expect(
			await ask({
				type: "set-docker-access",
				repo: "me/app",
				dockerAccess: true,
			}),
		).toEqual({ ok: true, result: null });
		expect(repos.value.repos[0]?.dockerAccess).toBe(true);
		await ask({
			type: "set-docker-access",
			repo: "me/app",
			dockerAccess: false,
		});
		expect(repos.value.repos[0]?.dockerAccess).toBe(false);
	});

	test("set-settings answers every setting", async () => {
		const { settings } = await serve();

		const answer = await ask({
			type: "set-settings",
			settings: { capacity: { maxParallelJobs: 1 } },
		});

		const expected = settingsSchema.parse({ capacity: { maxParallelJobs: 1 } });
		expect(answerSchema("set-settings").parse(answer)).toEqual({
			ok: true,
			result: expected,
		});
		expect(settings.value).toEqual(expected);
	});

	test("clear-cache clears the cache of a repo it serves", async () => {
		const { engine } = await serve([
			{ name: "me/app", paused: false, dockerAccess: false },
		]);

		const answer = await ask({ type: "clear-cache", repo: "me/app" });

		expect(answer).toEqual({ ok: true, result: null });
		expect(engine.calls).toContainEqual({
			method: "clearCache",
			args: ["me/app"],
		});
	});

	test("set-start-at-login turns the app's login item on", async () => {
		const { loginItem } = await serve();

		const answer = await ask({
			type: "set-start-at-login",
			startAtLogin: true,
		});

		expect(answer).toEqual({ ok: true, result: null });
		expect(loginItem.isOn()).toBe(true);
	});

	test("quit asks the app to quit, the way its Quit menu item does", async () => {
		const { quits } = await serve();

		const answer = await ask({ type: "quit" });

		expect(answer).toEqual({ ok: true, result: null });
		expect(quits.asked).toBe(1);
	});

	test("set-token keeps the token and never answers it", async () => {
		const { tokens } = await serve();

		const answer = await ask({
			type: "set-token",
			name: "app",
			token: "github_pat_secret",
		});

		expect(answer).toEqual({ ok: true, result: { failedRepos: [] } });
		expect(tokens.tokens.get("app")).toBe("github_pat_secret");
	});

	test("a token in a broken message does not come back", async () => {
		await serve();

		const answers = [
			await send('{"type":"set-token","token":"github_pat_secret"\n'),
			[
				await ask({
					type: "set-token",
					name: "app",
					token: "github_pat secret",
				}),
			],
		];

		expect(JSON.stringify(answers)).not.toContain("secret");
		expect(answers.flat()).toMatchObject([
			{ ok: false, error: { code: "bad-json" } },
			{ ok: false, error: { code: "invalid-message" } },
		]);
	});

	test("a change core refuses answers its code and why", async () => {
		await serve();

		expect(await ask({ type: "remove-repo", repo: "me/other" })).toEqual({
			ok: false,
			error: {
				code: "unknown-repo",
				message: "Backyard does not serve me/other",
			},
		});
	});

	test("a change that fails at GitHub answers failed, with GitHub's answer", async () => {
		const { github } = await serve();
		github.failNext(
			"setRunnerStatusToken",
			new GitHubError(
				"GET /repos/me/new/actions/secrets/public-key: 404 Not Found",
				404,
			),
		);

		expect(await ask({ type: "add-repo", repo: "me/new" })).toEqual({
			ok: false,
			error: {
				code: "failed",
				message: "GET /repos/me/new/actions/secrets/public-key: 404 Not Found",
			},
		});
	});
});

/** A client that subscribed, with the lines it got so far. */
async function subscribe(): Promise<{ client: Socket; lines: unknown[] }> {
	const client = connect(path);
	const lines: unknown[] = [];
	let rest = "";
	client.on("data", (chunk: Buffer) => {
		const parts = (rest + chunk.toString("utf8")).split("\n");
		rest = parts.pop() ?? "";
		lines.push(...parts.map((line) => JSON.parse(line)));
	});
	client.write(`${JSON.stringify({ type: "subscribe" })}\n`);
	await until(() => lines.length === 1);
	return { client, lines };
}

/** Waits until `check` holds, for at most two seconds of real time. */
async function until(check: () => boolean): Promise<void> {
	const deadline = Date.now() + 2_000;
	while (!check()) {
		if (Date.now() > deadline) throw new Error("Timed out");
		await new Promise((resolve) => setTimeout(resolve, 2));
	}
}

describe("subscribe", () => {
	test("answers, then sends every event of core as a line", async () => {
		const { core } = await serve([
			{ name: "me/app", paused: false, dockerAccess: false },
		]);
		const { client, lines } = await subscribe();

		await core.pause("me/app");
		await until(() => lines.length === 2);

		expect(lines[0]).toEqual({ ok: true, result: null });
		expect(eventLineSchema.parse(lines[1])).toEqual({
			event: { type: "gate", repo: "me/app", state: "offline" },
		});
		client.destroy();
	});

	test("a client that closes its side to end its message gets the answer, and the stream ends", async () => {
		await serve();
		const client = connect(path);
		const chunks: Buffer[] = [];
		client.on("data", (chunk: Buffer) => chunks.push(chunk));
		const closed = new Promise((resolve) => client.on("close", resolve));

		client.end(JSON.stringify({ type: "subscribe" }));
		await closed;

		expect(JSON.parse(Buffer.concat(chunks).toString())).toEqual({
			ok: true,
			result: null,
		});
	});

	test("cuts off a client that falls more than 1 MB behind, and goes on serving", async () => {
		const { gates } = await serve();
		const { client, lines } = await subscribe();
		client.pause();
		const closed = new Promise((resolve) => client.on("close", resolve));

		for (let count = 0; count < 40; count++) {
			gates.crash("me/app", "x".repeat(100_000));
		}
		client.resume();
		await closed;

		expect(lines.length).toBeLessThan(41);
		expect(await ask({ type: "status" })).toMatchObject({ ok: true });
	});
});

describe("the control socket answers invalid input with an error", () => {
	test("a line that is not JSON", async () => {
		await serve();

		expect(await send("status please\n")).toEqual([
			{
				ok: false,
				error: {
					code: "bad-json",
					message: "A message must be one line of JSON",
				},
			},
		]);
	});

	test("a message type it does not know, without repeating it", async () => {
		await serve();

		expect(await ask({ type: "github_pat_secret" })).toEqual({
			ok: false,
			error: {
				code: "unknown-message",
				message:
					"Unknown message type. Known: status, list-jobs, job-log, list-history, add-repo, remove-repo, pause, resume, set-docker-access, cancel-run, clear-cache, set-settings, set-start-at-login, set-token, quit, subscribe",
			},
		});
	});

	test("a message without a type", async () => {
		await serve();

		expect(await ask({ repo: "me/app" })).toMatchObject({
			ok: false,
			error: { code: "unknown-message" },
		});
	});

	test("a message with wrong fields, naming each", async () => {
		await serve();

		expect(
			await ask({ type: "add-repo", repo: "not a repo", extra: 1 }),
		).toEqual({
			ok: false,
			error: {
				code: "invalid-message",
				message: 'repo: Must be owner/name; Unrecognized key: "extra"',
			},
		});
	});

	test("a message larger than 64 KB, and then it closes the connection", async () => {
		await serve();

		expect(await send(Buffer.alloc(70 * 1024, "a"))).toEqual([
			{
				ok: false,
				error: {
					code: "too-large",
					message: "A message may be at most 64 KB",
				},
			},
		]);
	});

	test("keeps serving after each of them", async () => {
		await serve();
		await send("{\n");
		await send(Buffer.alloc(70 * 1024, "a"));

		expect(await ask({ type: "status" })).toMatchObject({ ok: true });
	});
});

/** Leaves a socket file behind, as an app killed with SIGKILL does. */
async function leaveStaleSocket(): Promise<void> {
	const child = spawn(process.execPath, [
		"-e",
		`require("node:net").createServer().listen(${JSON.stringify(path)}, () => console.log("listening"))`,
	]);
	await new Promise((resolve) => child.stdout.once("data", resolve));
	const ended = new Promise((resolve) => child.once("exit", resolve));
	child.kill("SIGKILL");
	await ended;
}

describe("the control socket's file", () => {
	test("is readable only by the user, and so is its folder", async () => {
		await chmod(folder, 0o755);
		await serve();

		expect((await stat(path)).mode & 0o777).toBe(0o600);
		expect((await stat(folder)).mode & 0o777).toBe(0o700);
	});

	test("replaces a socket file left by a crash", async () => {
		await leaveStaleSocket();
		expect((await stat(path)).isSocket()).toBe(true);

		await serve();

		expect(await ask({ type: "status" })).toMatchObject({ ok: true });
	});

	test("is not taken from another app that answers on it", async () => {
		const other = createServer();
		await new Promise<void>((resolve) => other.listen(path, resolve));

		await expect(serve()).rejects.toThrow(
			`Another Backyard answers on ${path}`,
		);
		await new Promise((resolve) => other.close(resolve));
	});

	test("does not replace a file that is not a socket", async () => {
		await writeFile(path, "mine");

		await expect(serve()).rejects.toThrow(`${path} exists and is not a socket`);
	});

	test("refuses a path longer than macOS allows for a socket, and still closes the folder to others", async () => {
		await chmod(folder, 0o755);
		path = socketPath(folder.padEnd(100, "x"));
		await mkdir(dirname(path), { mode: 0o755 });

		await expect(serve()).rejects.toThrow(
			/The control socket's path is \d+ bytes long, and macOS allows at most 103/,
		);
		expect((await stat(dirname(path))).mode & 0o777).toBe(0o700);
	});

	test("close lets an answer in flight finish", async () => {
		const { socket, github } = await serve();
		const setSecret = github.setRunnerStatusToken.bind(github);
		let asked = false;
		github.setRunnerStatusToken = async (repoName, value) => {
			asked = true;
			await new Promise((resolve) => setTimeout(resolve, 100));
			return setSecret(repoName, value);
		};
		const answer = ask({ type: "add-repo", repo: "me/new" });
		await until(() => asked);

		await socket.close();

		expect(await answer).toMatchObject({ ok: true });
	});

	test("close answers a client that has not sent its message yet that Backyard is quitting, and changes nothing after", async () => {
		const { socket, repos } = await serve();
		const client = connect(path);
		const chunks: Buffer[] = [];
		client.on("data", (chunk: Buffer) => chunks.push(chunk));
		client.on("error", () => undefined);
		await new Promise((resolve) => client.once("connect", resolve));
		const closing = socket.close();
		await until(() => chunks.length > 0);
		client.write(`${JSON.stringify({ type: "add-repo", repo: "me/new" })}\n`);
		await closing;

		expect(JSON.parse(Buffer.concat(chunks).toString())).toEqual({
			ok: false,
			error: { code: "not-running", message: "Backyard is quitting" },
		});
		expect(repos.value.repos).toEqual([]);
	});

	test("is removed by close, which also ends the open connections", async () => {
		const { socket } = await serve();
		const { client } = await subscribe();
		const silent = connect(path).resume();
		await new Promise((resolve) => silent.once("connect", resolve));
		const closed = (each: Socket) =>
			new Promise((resolve) => each.once("close", resolve));

		await Promise.all([socket.close(), closed(client), closed(silent)]);

		await expect(stat(path)).rejects.toThrow("ENOENT");
	});
});

describe("the control socket's clients", () => {
	test("a client that sends no whole message in time gets a timeout", async () => {
		await serve([], 50);

		expect(await send('{"type":')).toEqual([
			{
				ok: false,
				error: { code: "timeout", message: "No whole message came in time" },
			},
		]);
	});

	test("a client that sends its message a byte now and then still gets a timeout", async () => {
		await serve([], 100);
		const client = connect(path);
		const chunks: Buffer[] = [];
		client.on("data", (chunk: Buffer) => chunks.push(chunk));
		client.on("error", () => undefined);
		const trickle = setInterval(() => client.write(" "), 20);
		await until(() => chunks.length > 0);
		clearInterval(trickle);
		client.destroy();

		expect(JSON.parse(Buffer.concat(chunks).toString())).toMatchObject({
			ok: false,
			error: { code: "timeout" },
		});
	});

	test("a change that takes longer than the time limit still gets its answer", async () => {
		const { github } = await serve([], 50);
		const setSecret = github.setRunnerStatusToken.bind(github);
		github.setRunnerStatusToken = async (repoName, value) => {
			await new Promise((resolve) => setTimeout(resolve, 200));
			return setSecret(repoName, value);
		};

		expect(await ask({ type: "add-repo", repo: "me/new" })).toMatchObject({
			ok: true,
		});
	});

	test("a client may end its message by closing its side", async () => {
		await serve();
		const client = connect(path);
		const chunks: Buffer[] = [];
		client.on("data", (chunk: Buffer) => chunks.push(chunk));
		const closed = new Promise((resolve) => client.on("close", resolve));

		client.end(JSON.stringify({ type: "status" }));
		await closed;

		expect(JSON.parse(Buffer.concat(chunks).toString())).toMatchObject({
			ok: true,
		});
	});

	test("clients that go away before their answer do not stop the server", async () => {
		await serve();
		for (let count = 0; count < 20; count++) {
			const client = connect(path);
			client.on("error", () => undefined);
			client.write(`${JSON.stringify({ type: "status" })}\n`);
			client.destroy();
		}

		expect(await ask({ type: "status" })).toMatchObject({ ok: true });
	});

	test("many clients at once each get their answer", async () => {
		await serve();

		const answers = await Promise.all(
			Array.from({ length: 20 }, () => ask({ type: "status" })),
		);

		expect(answers.every((answer) => (answer as { ok: boolean }).ok)).toBe(
			true,
		);
	});
});
