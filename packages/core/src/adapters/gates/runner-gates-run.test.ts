import { describe, expect, test } from "vite-plus/test";
import { GateError } from "./gates.ts";
import {
	GATE,
	addedGate,
	fakeMac,
	installedGates,
} from "./runner-gates-setup.ts";

describe("RunnerGates.start", () => {
	test("runs the gate's listener under a watchdog, and the gate is online once it listens for jobs", async () => {
		const mac = fakeMac();
		const { gates, events } = await addedGate(mac);

		await gates.start("me/app");
		const listener = mac.processes.last;
		expect(listener.program).toBe(`${GATE}/bin/Runner.Listener`);
		expect(listener.args).toEqual(["run"]);
		expect(listener.options).toMatchObject({
			cwd: GATE,
			pidFile: `${GATE}/listener.pid`,
		});
		expect(events).toEqual([{ repo: "me/app", state: "starting" }]);

		listener.print("√ Connected to GitHub");
		listener.print("2026-12-08 19:20:21Z: Listening for Jobs");

		expect(events).toEqual([
			{ repo: "me/app", state: "starting" },
			{ repo: "me/app", state: "online" },
		]);
	});

	test("a gate that runs already is left as it is", async () => {
		const mac = fakeMac();
		const { gates } = await addedGate(mac);
		await gates.start("me/app");

		await gates.start("me/app");

		expect(mac.processes.started).toHaveLength(1);
	});

	test("a gate that is not added cannot start", async () => {
		const mac = fakeMac();
		const { gates } = await installedGates(mac);

		await expect(gates.start("me/app")).rejects.toThrow(
			new GateError("me/app has no gate: add it first"),
		);
		expect(mac.processes.started).toEqual([]);
	});
});

describe("RunnerGates.stop", () => {
	test("stops the gate through its watchdog, and resolves once it is offline", async () => {
		const mac = fakeMac();
		const { gates, events } = await addedGate(mac);
		await gates.start("me/app");
		mac.processes.last.print("Listening for Jobs");

		await gates.stop("me/app");

		expect(mac.processes.last.stopped).toBe(true);
		expect(events.at(-1)).toEqual({ repo: "me/app", state: "offline" });
	});

	test("a gate that does not run is no error", async () => {
		const mac = fakeMac();
		const { gates, events } = await addedGate(mac);

		await gates.stop("me/app");

		expect(events).toEqual([]);
	});
});

describe("RunnerGates, calls made while another runs", () => {
	test("a stop made while the gate starts is not lost", async () => {
		const mac = fakeMac();
		const { gates, events } = await addedGate(mac);

		const starting = gates.start("me/app");
		await gates.stop("me/app");
		await starting;

		expect(mac.processes.started.every((each) => each.stopped)).toBe(true);
		expect(events.at(-1)).toEqual({ repo: "me/app", state: "offline" });
	});

	test("a start made while the gate stops starts it again", async () => {
		const mac = fakeMac();
		const { gates, events } = await addedGate(mac);
		await gates.start("me/app");

		const stopping = gates.stop("me/app");
		await gates.start("me/app");
		await stopping;

		expect(mac.processes.started).toHaveLength(2);
		expect(mac.processes.last.stopped).toBe(false);
		expect(events.at(-1)).toEqual({ repo: "me/app", state: "starting" });
	});

	test("a remove made while the gate starts leaves no listener running", async () => {
		const mac = fakeMac();
		const { gates } = await addedGate(mac);

		const starting = gates.start("me/app");
		await gates.remove("me/app");
		await starting;

		expect(mac.processes.started.every((each) => each.stopped)).toBe(true);
	});
});

describe("RunnerGates, a gate that ends on its own", () => {
	test("is an error, with the listener's exit code and its last line", async () => {
		const mac = fakeMac();
		const { gates, events } = await addedGate(mac);
		await gates.start("me/app");
		mac.processes.last.print("Listening for Jobs");

		mac.processes.last.print("An error occurred: Runner version is deprecated");
		mac.processes.last.exit(7);
		await settled();

		expect(events.at(-1)).toEqual({
			repo: "me/app",
			state: "error",
			message:
				"Runner.Listener exited with code 7: An error occurred: Runner version is deprecated",
		});
		await gates.start("me/app");
		expect(mac.processes.started).toHaveLength(2);
	});

	test("a listener that cannot be started is an error, and the gate can start again", async () => {
		const mac = fakeMac();
		const { gates, events } = await addedGate(mac);
		mac.processes.startError = new Error("spawn E2BIG");

		await gates.start("me/app");

		expect(events).toEqual([
			{ repo: "me/app", state: "starting" },
			{
				repo: "me/app",
				state: "error",
				message: "Cannot start Runner.Listener: spawn E2BIG",
			},
		]);
		await gates.start("me/app");
		expect(mac.processes.started).toHaveLength(1);
	});

	test("an error names only what the listener printed since it last started", async () => {
		const mac = fakeMac();
		const { gates, events } = await addedGate(mac);
		await gates.start("me/app");
		mac.processes.last.print("Failed to connect to GitHub");
		mac.processes.last.exit(2);
		await until(() => mac.processes.started.length === 2);

		mac.processes.last.exit(1);
		await settled();

		expect(events.at(-1)).toEqual({
			repo: "me/app",
			state: "error",
			message: "Runner.Listener exited with code 1: ",
		});
	});

	test("starts again after a retryable error (exit code 2), as run.sh does", async () => {
		const mac = fakeMac();
		const { gates, events } = await addedGate(mac);
		await gates.start("me/app");

		mac.processes.last.print("Failed to connect to GitHub");
		mac.processes.last.exit(2);
		await until(() => mac.processes.started.length === 2);

		expect(events).toEqual([
			{ repo: "me/app", state: "starting" },
			{
				repo: "me/app",
				state: "starting",
				message:
					"Starting again after a retryable error: Failed to connect to GitHub",
			},
		]);
		expect(mac.processes.last.program).toBe(`${GATE}/bin/Runner.Listener`);
	});

	test("stopped while it waits to start again, it does not start", async () => {
		const mac = fakeMac();
		const { gates, events } = await addedGate(mac, { restartDelayMs: 50 });
		await gates.start("me/app");
		mac.processes.last.exit(2);
		await settled();

		await gates.stop("me/app");
		await new Promise((resolve) => setTimeout(resolve, 100));

		expect(mac.processes.started).toHaveLength(1);
		expect(events.at(-1)).toEqual({ repo: "me/app", state: "offline" });
	});
});

/** Lets the gates react to what a fake program did. */
async function settled(): Promise<void> {
	await new Promise((resolve) => setImmediate(resolve));
}

/**
 * Waits until `check` holds, at most 2 s. It waits on the clock, not on
 * rounds of the event loop: a restart timer of 0 ms still fires only after
 * a millisecond, and a fast loop can run many rounds before it.
 */
async function until(check: () => boolean): Promise<void> {
	const deadline = Date.now() + 2_000;
	while (!check() && Date.now() < deadline) {
		await new Promise((resolve) => setTimeout(resolve, 5));
	}
	expect(check()).toBe(true);
}

describe("RunnerGates.stopLeftovers, after the app and the watchdog were killed", () => {
	const LISTENER = `${GATE}/bin/Runner.Listener run`;

	async function leftover(command: string) {
		const mac = fakeMac();
		const { gates } = await addedGate(mac, { leftoverGraceMs: 50 });
		await mac.files.writeText(`${GATE}/listener.pid`, "4242");
		mac.processes.commandLines.set(4242, command);
		return { mac, gates };
	}

	test("stops a gate's listener left running", async () => {
		const { mac, gates } = await leftover(LISTENER);

		await gates.stopLeftovers();

		expect(mac.processes.signals).toEqual([{ pid: 4242, signal: "SIGTERM" }]);
		expect(await mac.files.exists(`${GATE}/listener.pid`)).toBe(false);
	});

	test("kills a listener that has not ended after the grace time", async () => {
		const { mac, gates } = await leftover(LISTENER);
		mac.processes.ignoreSigterm.add(4242);

		await gates.stopLeftovers();

		expect(mac.processes.signals).toEqual([
			{ pid: 4242, signal: "SIGTERM" },
			{ pid: 4242, signal: "SIGKILL" },
		]);
	});

	test("leaves a process alone that is not the gate's listener, as after a reboot", async () => {
		const { mac, gates } = await leftover("/usr/bin/vim notes.md");

		await gates.stopLeftovers();

		expect(mac.processes.signals).toEqual([]);
		expect(await mac.files.exists(`${GATE}/listener.pid`)).toBe(false);
	});

	test("is no error when the process is gone", async () => {
		const { mac, gates } = await leftover(LISTENER);
		mac.processes.commandLines.clear();

		await gates.stopLeftovers();

		expect(mac.processes.signals).toEqual([]);
	});
});
