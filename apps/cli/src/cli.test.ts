import { mkdtemp, rm } from "node:fs/promises";
import { createServer, type Server } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { afterEach, beforeEach, describe, expect, test } from "vite-plus/test";
import { runCli } from "./cli.ts";

let folder: string;
let socket: string;
let server: Server | undefined;

beforeEach(async () => {
	folder = await mkdtemp(join(tmpdir(), "backyard-cli-"));
	socket = join(folder, "backyard.sock");
});

afterEach(async () => {
	await new Promise((resolve) => (server ? server.close(resolve) : resolve(0)));
	server = undefined;
	await rm(folder, { recursive: true, force: true });
});

type Message = { type: string } & Record<string, unknown>;

/**
 * A stand-in for the app on the socket: it keeps every message it gets and
 * answers each with what `answer` gives for it, as one line of JSON.
 */
async function fakeApp(answer: (message: Message) => unknown) {
	const received: Message[] = [];
	server = createServer((connection) => {
		let text = "";
		connection.setEncoding("utf8");
		connection.on("data", (chunk: string) => {
			text += chunk;
			const end = text.indexOf("\n");
			if (end === -1) return;
			const message = JSON.parse(text.slice(0, end)) as Message;
			received.push(message);
			connection.end(`${JSON.stringify(answer(message))}\n`);
		});
	});
	await new Promise<void>((resolve) => server?.listen(socket, resolve));
	return received;
}

/**
 * Runs the CLI with `args`, `input` on its stdin (a text, or a stream that
 * may never end), and keeps what it prints. The app gets 200 ms to answer.
 */
async function cli(args: string[], input: string | Readable = "") {
	let stdout = "";
	let stderr = "";
	const code = await runCli(args, {
		socket,
		stdin:
			typeof input === "string" ? Readable.from(input ? [input] : []) : input,
		stdout: { write: (text: string) => (stdout += text) },
		stderr: { write: (text: string) => (stderr += text) },
		answerLimitMs: { query: 200, change: 200 },
	});
	return { code, stdout, stderr };
}

const settings = {
	capacity: { maxParallelJobs: 3, whenFull: "offline", maxTotalJobs: 6 },
	github: { pollSeconds: 2 },
	logs: { keepDays: 30, maxCopyMegabytes: 100, maxJobFolderMegabytes: 1024 },
};

const status = {
	state: "running",
	paused: false,
	dockerReady: true,
	images: {
		job: "ghcr.io/philfreshman/backyard-runner:2.338.2-5",
		dind: "ghcr.io/philfreshman/backyard-dind-rootless:29.10.1-1",
	},
	load: { running: 1, waiting: 1 },
	settings,
	startAtLogin: false,
	repos: [
		{ name: "me/app", paused: false, dockerAccess: false, gate: "online" },
		{ name: "me/lib", paused: true, dockerAccess: true, gate: "offline" },
	],
};

const job = {
	id: 7,
	repo: "me/app",
	queuedAt: "2026-12-10T09:00:00.000Z",
	name: "test",
	runId: 70,
	workflowName: "CI",
	headBranch: "main",
	event: "push",
	headRepository: "me/app",
	runUrl: "https://github.com/me/app/actions/runs/70",
};

const jobs = {
	running: [
		{
			container: "backyard-job-1",
			repo: "me/app",
			since: "2026-12-10T09:00:01.000Z",
			job,
		},
	],
	waiting: [{ ...job, id: 8, name: "lint" }],
};

function ok(result: unknown) {
	return { ok: true, result };
}

describe("when the app is not running", () => {
	test("says so and fails", async () => {
		const { code, stderr } = await cli(["status"]);

		expect(code).toBe(1);
		expect(stderr).toContain("Backyard is not running");
	});
});

describe("when the app closes the connection without answering", () => {
	test("says so and fails", async () => {
		server = createServer((connection) =>
			connection.once("data", () => connection.end()),
		);
		await new Promise<void>((resolve) => server?.listen(socket, resolve));

		const { code, stderr } = await cli(["status"]);

		expect(code).toBe(1);
		expect(stderr).toBe("Backyard closed the connection without an answer.\n");
	});
});

describe("when the app does not answer in time", () => {
	test("says so and fails", async () => {
		// Reads the message and never answers.
		server = createServer((connection) => connection.resume());
		await new Promise<void>((resolve) => server?.listen(socket, resolve));

		const { code, stderr } = await cli(["status"]);

		expect(code).toBe(1);
		expect(stderr).toBe("Backyard did not answer status within 0.2 s.\n");
	});
});

describe("status", () => {
	test("shows core, Docker, the jobs, the capacity and each repo's gate", async () => {
		const received = await fakeApp((message) =>
			message.type === "status" ? ok(status) : ok(jobs),
		);

		const { code, stdout } = await cli(["status"]);

		expect(code).toBe(0);
		expect(received).toEqual([{ type: "status" }, { type: "list-jobs" }]);
		expect(stdout).toBe(
			[
				"Backyard: running",
				"Docker: ready",
				"Jobs: 1 running, 1 waiting (at most 3 at once; when full, gates go offline)",
				"",
				"Repos:",
				"  me/app  gate online",
				"  me/lib  gate offline, paused, Docker access",
				"",
				"Running:",
				"  me/app  CI / test (main)",
				"",
				"Waiting:",
				"  me/app  CI / lint (main)",
				"",
			].join("\n"),
		);
	});
});

describe("status with a newer runner", () => {
	test.each([
		[5.5, "must run it by DAY (6 days left)"],
		[0.5, "must run it by DAY (1 day left)"],
		[-2, "had to run it by DAY, so they may no longer work"],
	])("%s days before the deadline says so", async (days, when) => {
		const deadline = new Date(Date.now() + days * 24 * 60 * 60 * 1000);
		await fakeApp((message) =>
			message.type === "status"
				? ok({
						...status,
						runnerUpdate: {
							pinned: "2.338.2",
							latest: "2.340.0",
							deadline: deadline.toISOString(),
						},
					})
				: ok(jobs),
		);

		const { code, stdout } = await cli(["status"]);

		expect(code).toBe(0);
		expect(stdout.split("\n")[3]).toBe(
			`Runner: 2.340.0 is out; the gates run 2.338.2 and ${when.replace("DAY", deadline.toLocaleDateString("en-CA"))}. Move the job image to it (JOB_IMAGE in docker.ts), then run bun run app:install.`,
		);
	});
});

function failed(code: string, message: string) {
	return { ok: false, error: { code, message } };
}

describe("an error answer", () => {
	test("prints the app's message and fails", async () => {
		await fakeApp(() => failed("not-running", "Core is still starting"));

		const { code, stderr } = await cli(["status"]);

		expect(code).toBe(1);
		expect(stderr).toBe("Core is still starting\n");
	});
});

const repo = { name: "me/app", paused: false, dockerAccess: false };

describe("an answer this CLI cannot read", () => {
	test("says to install the CLI from the same version as the app, and fails", async () => {
		await fakeApp(() => ok({ state: "running" }));

		const { code, stderr } = await cli(["status"]);

		expect(code).toBe(1);
		expect(stderr).toBe(
			"The app's answer to status does not fit this CLI. Install the CLI from the same version as the app.\n",
		);
	});
});

describe("add-repo", () => {
	test("adds the repo without Docker access", async () => {
		const received = await fakeApp(() => ok(repo));

		const { code, stdout } = await cli(["add-repo", "me/app"]);

		expect(code).toBe(0);
		expect(received).toEqual([
			{ type: "add-repo", repo: "me/app", dockerAccess: false },
		]);
		expect(stdout).toBe(
			"Added me/app: its RUNNER_STATUS_TOKEN secret is set and its gate registered.\n",
		);
	});

	test("--docker-access gives its jobs their own Docker", async () => {
		const received = await fakeApp(() => ok({ ...repo, dockerAccess: true }));

		const { code } = await cli(["add-repo", "me/app", "--docker-access"]);

		expect(code).toBe(0);
		expect(received).toEqual([
			{ type: "add-repo", repo: "me/app", dockerAccess: true },
		]);
	});

	test("without a RUNNER_STATUS_TOKEN value yet, reads it from stdin, stores it and adds the repo", async () => {
		let tokenSet = false;
		const received = await fakeApp((message) => {
			if (message.type === "set-token") {
				tokenSet = true;
				return ok({ failedRepos: [] });
			}
			return tokenSet
				? ok(repo)
				: failed("no-runner-status-token", "Set the token first");
		});

		const { code, stdout } = await cli(
			["add-repo", "me/app"],
			"status-token\n",
		);

		expect(code).toBe(0);
		expect(received).toEqual([
			{ type: "add-repo", repo: "me/app", dockerAccess: false },
			{ type: "set-token", name: "runnerStatus", token: "status-token" },
			{ type: "add-repo", repo: "me/app", dockerAccess: false },
		]);
		expect(stdout).toContain("Added me/app");
	});
});

describe("remove-repo", () => {
	test("removes the repo", async () => {
		const received = await fakeApp(() => ok(null));

		const { code, stdout } = await cli(["remove-repo", "me/app"]);

		expect(code).toBe(0);
		expect(received).toEqual([{ type: "remove-repo", repo: "me/app" }]);
		expect(stdout).toBe(
			"Removed me/app: its gate is gone. Its running jobs finish.\n",
		);
	});
});

describe("pause and resume", () => {
	test("pause with a repo pauses that repo", async () => {
		const received = await fakeApp(() => ok(null));

		const { code, stdout } = await cli(["pause", "me/app"]);

		expect(code).toBe(0);
		expect(received).toEqual([{ type: "pause", repo: "me/app" }]);
		expect(stdout).toBe("Paused me/app: its jobs go to GitHub.\n");
	});

	test("pause without a repo pauses Backyard as a whole, until the app restarts", async () => {
		const received = await fakeApp(() => ok(null));

		const { code, stdout } = await cli(["pause"]);

		expect(code).toBe(0);
		expect(received).toEqual([{ type: "pause" }]);
		expect(stdout).toBe(
			"Paused Backyard until you resume it or the app restarts: every job goes to GitHub.\n",
		);
	});

	test("resume with a repo resumes that repo", async () => {
		const received = await fakeApp(() => ok(null));

		const { code, stdout } = await cli(["resume", "me/app"]);

		expect(code).toBe(0);
		expect(received).toEqual([{ type: "resume", repo: "me/app" }]);
		expect(stdout).toBe("Resumed me/app.\n");
	});

	test("resume without a repo resumes Backyard as a whole", async () => {
		const received = await fakeApp(() => ok(null));

		const { code, stdout } = await cli(["resume"]);

		expect(code).toBe(0);
		expect(received).toEqual([{ type: "resume" }]);
		expect(stdout).toBe("Resumed Backyard.\n");
	});
});

describe("quit", () => {
	test("asks the app to quit, as its Quit menu item does", async () => {
		const received = await fakeApp(() => ok(null));

		const { code, stdout } = await cli(["quit"]);

		expect(code).toBe(0);
		expect(received).toEqual([{ type: "quit" }]);
		expect(stdout).toBe(
			"Backyard is quitting. With drain on quit on, it first sends the jobs waiting for the Mac to GitHub.\n",
		);
	});
});

describe("token set", () => {
	test("stores the app's GitHub token, read from stdin", async () => {
		const received = await fakeApp(() => ok({ failedRepos: [] }));

		const { code, stdout } = await cli(["token", "set"], "app-token\n");

		expect(code).toBe(0);
		expect(received).toEqual([
			{ type: "set-token", name: "app", token: "app-token" },
		]);
		expect(stdout).toBe("Stored the app's GitHub token.\n");
	});

	test("runner-status stores the RUNNER_STATUS_TOKEN value and names the repos it could not reach", async () => {
		const received = await fakeApp(() =>
			ok({ failedRepos: [{ repo: "me/lib", message: "GitHub said 403" }] }),
		);

		const { code, stderr } = await cli(
			["token", "set", "runner-status"],
			"status-token\n",
		);

		expect(code).toBe(1);
		expect(received).toEqual([
			{ type: "set-token", name: "runnerStatus", token: "status-token" },
		]);
		expect(stderr).toBe(
			"Stored the token, but could not set the RUNNER_STATUS_TOKEN secret of:\n  me/lib: GitHub said 403\n",
		);
	});

	test("reads the token from the first line of stdin, without waiting for stdin to end", async () => {
		const received = await fakeApp(() => ok({ failedRepos: [] }));
		const stdin = new Readable({ read() {} });
		stdin.push("app-token\n");

		const { code } = await cli(["token", "set"], stdin);

		expect(code).toBe(0);
		expect(received).toEqual([
			{ type: "set-token", name: "app", token: "app-token" },
		]);
	});

	test("without a token on stdin, sends nothing and fails", async () => {
		const received = await fakeApp(() => ok({ failedRepos: [] }));

		const { code, stderr } = await cli(["token", "set"], "\n");

		expect(code).toBe(1);
		expect(received).toEqual([]);
		expect(stderr).toBe("No token given.\n");
	});
});

describe("a secret as an argument", () => {
	test("token set refuses a token as its argument, without repeating it, and sends nothing", async () => {
		const received = await fakeApp(() => ok({ failedRepos: [] }));

		const { code, stderr } = await cli(["token", "set", "ghp_secret"]);

		expect(code).toBe(2);
		expect(received).toEqual([]);
		expect(stderr).toContain("shell history");
		expect(stderr).not.toContain("ghp_secret");
	});

	test("an argument too many is refused without repeating it", async () => {
		const received = await fakeApp(() => ok(repo));

		const { code, stderr } = await cli(["add-repo", "me/app", "ghp_secret"]);

		expect(code).toBe(2);
		expect(received).toEqual([]);
		expect(stderr).toBe(
			"Too many arguments.\nUsage: backyard add-repo owner/name [--docker-access]\n",
		);
	});
});

describe("docker-access", () => {
	test("on turns Docker access of a repo on, for its jobs from now on", async () => {
		const received = await fakeApp(() => ok(null));

		const { code, stdout } = await cli(["docker-access", "me/app", "on"]);

		expect(code).toBe(0);
		expect(received).toEqual([
			{ type: "set-docker-access", repo: "me/app", dockerAccess: true },
		]);
		expect(stdout).toBe(
			"Turned on Docker access for me/app: its jobs from now on get their own Docker, which runs any image and any code with the repo's secrets.\n",
		);
	});

	test("off turns it off, for its jobs from now on", async () => {
		const received = await fakeApp(() => ok(null));

		const { code, stdout } = await cli(["docker-access", "me/app", "off"]);

		expect(code).toBe(0);
		expect(received).toEqual([
			{ type: "set-docker-access", repo: "me/app", dockerAccess: false },
		]);
		expect(stdout).toBe(
			"Turned off Docker access for me/app: its jobs from now on get no Docker.\n",
		);
	});

	test("anything but on or off is refused, and sends nothing", async () => {
		const received = await fakeApp(() => ok(null));

		const { code, stderr } = await cli(["docker-access", "me/app", "yes"]);

		expect(code).toBe(2);
		expect(received).toEqual([]);
		expect(stderr).toBe(
			"Say on or off.\nUsage: backyard docker-access owner/name on|off\n",
		);
	});
});

describe("usage", () => {
	test("help lists every command", async () => {
		const { code, stdout } = await cli(["help"]);

		expect(code).toBe(0);
		for (const command of [
			"add-repo",
			"remove-repo",
			"status",
			"pause",
			"resume",
			"docker-access",
			"token set",
			"quit",
		]) {
			expect(stdout).toContain(`backyard ${command}`);
		}
	});

	test("an unknown command, or none, shows the commands and fails", async () => {
		for (const args of [["frobnicate"], []]) {
			const { code, stderr } = await cli(args);

			expect(code).toBe(2);
			expect(stderr).toContain("backyard add-repo");
		}
	});
});
