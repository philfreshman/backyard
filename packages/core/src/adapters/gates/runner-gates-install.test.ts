import { describe, expect, test } from "vite-plus/test";
import { GateError } from "./gates.ts";
import {
	DATA,
	GATE,
	addedGate,
	fakeMac,
	runnerGates,
} from "./runner-gates-setup.ts";

describe("RunnerGates.install", () => {
	test("downloads the runner, checks its SHA-256 and unpacks it into runner/<version>", async () => {
		const mac = fakeMac();
		const { gates } = runnerGates(mac);

		await gates.install("2.338.2");

		expect(mac.releases.downloads).toEqual(["2.338.2"]);
		expect(mac.processes.runs).toEqual([
			{
				program: "tar",
				args: [
					"-xzf",
					`${DATA}/runner/2.338.2.tar.gz`,
					"-C",
					`${DATA}/runner/2.338.2.partial`,
				],
				options: { cwd: `${DATA}/runner` },
			},
		]);
		expect(await mac.files.list(`${DATA}/runner`)).toEqual(["2.338.2"]);
		expect(
			await mac.files.readText(`${DATA}/runner/2.338.2/bin/Runner.Listener`),
		).toBe("listener 2.338.2");
	});

	test("an installed version is not downloaded again", async () => {
		const mac = fakeMac();
		await runnerGates(mac).gates.install("2.338.2");

		await runnerGates(mac).gates.install("2.338.2");

		expect(mac.releases.downloads).toEqual(["2.338.2"]);
	});

	test("refuses a package whose SHA-256 is not the one in the release notes, and keeps nothing of it", async () => {
		const mac = fakeMac();
		mac.releases.shas.set("2.338.2", "0".repeat(64));
		const { gates } = runnerGates(mac);

		await expect(gates.install("2.338.2")).rejects.toThrow(
			new GateError(
				"The runner package 2.338.2 does not have the SHA-256 its release notes give",
			),
		);
		expect(mac.processes.runs).toEqual([]);
		expect(await mac.files.list(`${DATA}/runner`)).toEqual([]);
	});

	test("replaces what an install cut short left in runner/, rather than unpack into it", async () => {
		const mac = fakeMac();
		await mac.files.writeText(`${DATA}/runner/2.338.2/bin/de/old.dll`, "old");
		await mac.files.writeText(`${DATA}/runner/2.338.2.partial/old.dll`, "old");
		const { gates } = runnerGates(mac);

		await gates.install("2.338.2");

		const installed = `${DATA}/runner/2.338.2`;
		expect(await mac.files.exists(`${installed}/bin/Runner.Listener`)).toBe(
			true,
		);
		expect(await mac.files.exists(`${installed}/bin/de/old.dll`)).toBe(false);
		expect(await mac.files.exists(`${installed}/old.dll`)).toBe(false);
	});

	test("a package that does not unpack leaves nothing behind, so the next install starts again", async () => {
		const mac = fakeMac();
		const unpack = mac.processes.onRun;
		mac.processes.onRun = () => ({
			code: 2,
			output: "tar: Error opening archive\n",
		});
		const { gates } = runnerGates(mac);

		await expect(gates.install("2.338.2")).rejects.toThrow(
			new GateError(
				"Unpacking the runner package 2.338.2 failed with exit code 2: tar: Error opening archive",
			),
		);
		expect(await mac.files.list(`${DATA}/runner`)).toEqual([]);

		mac.processes.onRun = unpack;
		await gates.install("2.338.2");
		expect(await mac.files.list(`${DATA}/runner`)).toEqual(["2.338.2"]);
	});
});

describe("RunnerGates.install, an update", () => {
	test("moves a running gate to the new version: stops it, rebuilds its bin/ with the stub, starts it again, then deletes the old version", async () => {
		const mac = fakeMac();
		const { gates, events } = await addedGate(mac);
		await gates.start("me/app");
		const old = mac.processes.last;
		old.print("Listening for Jobs");

		await gates.install("2.339.0");

		expect(old.stopped).toBe(true);
		expect(mac.processes.started).toHaveLength(2);
		expect(events.slice(2)).toEqual([
			{ repo: "me/app", state: "offline" },
			{ repo: "me/app", state: "starting" },
		]);
		expect(await mac.files.readText(`${GATE}/bin/Runner.Listener`)).toBe(
			"listener 2.339.0",
		);
		expect(await mac.files.readText(`${GATE}/bin/Runner.Worker`)).toContain(
			"A Backyard gate never runs jobs.",
		);
		expect(await mac.files.exists(`${GATE}/bin/Runner.Worker.dll`)).toBe(false);
		expect(await mac.files.list(`${DATA}/runner`)).toEqual(["2.339.0"]);
	});

	test("moves a gate that does not run without starting it", async () => {
		const mac = fakeMac();
		const { gates } = await addedGate(mac);

		await gates.install("2.339.0");

		expect(mac.processes.started).toEqual([]);
		expect(await mac.files.readText(`${GATE}/bin/Runner.Listener`)).toBe(
			"listener 2.339.0",
		);
		expect(await mac.files.exists(`${GATE}/.runner`)).toBe(true);
	});
});
