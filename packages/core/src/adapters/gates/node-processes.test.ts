import { spawn } from "node:child_process";
import { mkdtemp, readFile, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, test } from "vite-plus/test";
import { NodeProcesses, watchdogSpawn } from "./node-processes.ts";

/**
 * Stand-in programs for a gate's `Runner.Listener`: Node scripts, so the
 * tests need no runner and register nothing with GitHub.
 */
const NODE = process.execPath;

let folder: string;

beforeEach(async () => {
	folder = await mkdtemp(join(tmpdir(), "backyard-processes-"));
});

afterEach(async () => {
	// A failed test can leave its stand-in gate running.
	const pid = Number(await contents(join(folder, "listener.pid")));
	if (pid && isAlive(pid)) process.kill(pid, "SIGKILL");
	await rm(folder, { recursive: true, force: true });
});

function watched(processes: NodeProcesses, script: string) {
	const lines: string[] = [];
	const child = processes.startWatched(NODE, ["-e", script], {
		cwd: folder,
		pidFile: join(folder, "listener.pid"),
		onLine: (line) => lines.push(line),
	});
	return { child, lines };
}

describe("NodeProcesses.run", () => {
	test("answers the exit code and the output, in the folder and with the environment given", async () => {
		const script =
			"console.log(process.cwd()); console.error(process.env.SECRET); process.exit(3);";

		const result = await new NodeProcesses().run(NODE, ["-e", script], {
			cwd: folder,
			env: { SECRET: "from the environment" },
		});

		expect(result.code).toBe(3);
		expect(result.output.split("\n").sort()).toEqual(
			["", "from the environment", await realpath(folder)].sort(),
		);
	});

	test("keeps a character whole that reaches it in two pieces", async () => {
		// "√" is three bytes in UTF-8; the program writes its first byte apart.
		const script =
			"process.stdout.write(Buffer.from([0xe2])); setTimeout(() => process.stdout.write(Buffer.from([0x88, 0x9a])), 100);";

		const result = await new NodeProcesses().run(NODE, ["-e", script], {
			cwd: folder,
		});

		expect(result.output).toBe("√");
	});

	test("throws when the program cannot be started", async () => {
		await expect(
			new NodeProcesses().run(join(folder, "missing"), [], { cwd: folder }),
		).rejects.toMatchObject({ code: "ENOENT" });
	});
});

describe("NodeProcesses.startWatched", () => {
	test("passes on the program's lines and its exit code", async () => {
		const { child, lines } = watched(
			new NodeProcesses(),
			'console.log("Connected"); console.error("Listening for Jobs"); process.exit(2);',
		);

		expect(await child.exited).toBe(2);
		expect(lines).toEqual(["Connected", "Listening for Jobs"]);
	});
});

/** A stand-in gate: prints a line, notes a SIGTERM in a file, then ends. */
function standInGate(markerFile: string): string {
	return `
		process.on("SIGTERM", () => {
			require("node:fs").writeFileSync(${JSON.stringify(markerFile)}, "SIGTERM");
			process.exit(0);
		});
		console.log("Listening for Jobs");
		setInterval(() => {}, 1000);
	`;
}

describe("NodeProcesses.startWatched, stopping", () => {
	test("stop sends the program SIGTERM through its watchdog", async () => {
		const marker = join(folder, "stopped");
		const { child, lines } = watched(new NodeProcesses(), standInGate(marker));
		await until(() => lines.length > 0);

		child.stop();

		expect(await child.exited).toBe(0);
		expect(await readFile(marker, "utf8")).toBe("SIGTERM");
	});
});

describe("NodeProcesses.startWatched, a program that does not stop", () => {
	test("gets SIGKILL once the grace time is up", async () => {
		const ignoresTerm =
			'process.on("SIGTERM", () => {}); console.log("up"); setInterval(() => {}, 1000);';
		const { child, lines } = watched(
			new NodeProcesses({ stopGraceMs: 200 }),
			ignoresTerm,
		);
		await until(() => lines.length > 0);

		child.stop();

		expect(await child.exited).toBe(137);
	});
});

describe("NodeProcesses.startWatched, a program that cannot start", () => {
	test("ends with 127 and says why", async () => {
		const lines: string[] = [];
		const child = new NodeProcesses().startWatched(
			join(folder, "missing"),
			["run"],
			{
				cwd: folder,
				pidFile: join(folder, "listener.pid"),
				onLine: (line) => lines.push(line),
			},
		);

		expect(await child.exited).toBe(127);
		expect(lines).toEqual([
			expect.stringMatching(/^Cannot start .*missing: .*ENOENT/),
		]);
	});
});

describe("NodeProcesses.startWatched, a PID file that cannot be written", () => {
	test("stops the program rather than leave it running without its PID", async () => {
		const marker = join(folder, "still running");
		// Notes after half a second that it still runs, and ends after 10 s, so
		// a watchdog that fails leaves no process behind for long.
		const gate = `
			const { writeFileSync } = require("node:fs");
			setTimeout(() => writeFileSync(${JSON.stringify(marker)}, "yes"), 500);
			setTimeout(() => process.exit(9), 10_000);
		`;
		const lines: string[] = [];
		const child = new NodeProcesses().startWatched(NODE, ["-e", gate], {
			cwd: folder,
			pidFile: join(folder, "missing", "listener.pid"),
			onLine: (line) => lines.push(line),
		});

		expect(await child.exited).toBe(127);
		expect(lines).toEqual([
			expect.stringMatching(/^Cannot write .*listener\.pid: .*ENOENT/),
		]);
		await new Promise((resolve) => setTimeout(resolve, 1_000));
		expect(await contents(marker)).toBeUndefined();
	});
});

describe("NodeProcesses, a process found by its PID", () => {
	test("the watchdog writes the program's PID, and commandLine names the program", async () => {
		const processes = new NodeProcesses();
		const { child, lines } = watched(processes, standInGate("/dev/null"));
		await until(() => lines.length > 0);
		const pid = Number(await readFile(join(folder, "listener.pid"), "utf8"));

		expect(await processes.commandLine(pid)).toMatch(
			new RegExp(`^${NODE} -e .*Listening for Jobs`, "s"),
		);
		child.stop();
		await child.exited;
		expect(await processes.commandLine(pid)).toBeUndefined();
	});

	test("signal sends a signal, and is no error once the process is gone", async () => {
		const processes = new NodeProcesses();
		const marker = join(folder, "stopped");
		const { child, lines } = watched(processes, standInGate(marker));
		await until(() => lines.length > 0);
		const pid = Number(await readFile(join(folder, "listener.pid"), "utf8"));

		processes.signal(pid, "SIGTERM");

		expect(await child.exited).toBe(0);
		expect(await readFile(marker, "utf8")).toBe("SIGTERM");
		processes.signal(pid, "SIGKILL");
	});
});

describe("a watched program when the app dies", () => {
	test("gets SIGTERM when the app is killed with SIGKILL", async () => {
		const marker = join(folder, "stopped");
		const pidFile = join(folder, "listener.pid");
		const app = standInApp(
			watchdogSpawn(NODE, ["-e", standInGate(marker)], {
				cwd: folder,
				pidFile,
				node: NODE,
				stopGraceMs: 10_000,
			}),
		);
		await until(() => app.lines.includes("Listening for Jobs"));

		app.kill();

		await untilAsync(async () => (await contents(marker)) === "SIGTERM");
		const pid = Number(await readFile(pidFile, "utf8"));
		await until(() => !isAlive(pid));
	});
});

/**
 * A stand-in for the app: a Node process that starts a watchdog the way
 * `startWatched` does and passes on the program's lines. `kill` ends it with
 * SIGKILL, as a crash would.
 */
function standInApp(watchdog: ReturnType<typeof watchdogSpawn>) {
	const script = `
		const { spawn } = require("node:child_process");
		const { command, args, options } = JSON.parse(process.argv[1]);
		spawn(command, args, options).stdout.pipe(process.stdout);
	`;
	const app = spawn(NODE, ["-e", script, JSON.stringify(watchdog)], {
		stdio: ["ignore", "pipe", "inherit"],
	});
	const lines: string[] = [];
	app.stdout.on("data", (chunk: Buffer) =>
		lines.push(...chunk.toString().split("\n")),
	);
	return { lines, kill: () => app.kill("SIGKILL") };
}

function isAlive(pid: number): boolean {
	try {
		process.kill(pid, 0);
		return true;
	} catch {
		return false;
	}
}

async function contents(file: string): Promise<string | undefined> {
	return readFile(file, "utf8").catch(() => undefined);
}

async function untilAsync(check: () => Promise<boolean>): Promise<void> {
	const deadline = Date.now() + 5_000;
	while (!(await check())) {
		if (Date.now() > deadline) throw new Error("Timed out");
		await new Promise((resolve) => setTimeout(resolve, 20));
	}
}

/** Waits until `check` holds, at most 5 s. */
async function until(check: () => boolean): Promise<void> {
	const deadline = Date.now() + 5_000;
	while (!check()) {
		if (Date.now() > deadline) throw new Error("Timed out");
		await new Promise((resolve) => setTimeout(resolve, 20));
	}
}
