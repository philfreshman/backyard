import { describe, expect, test } from "vite-plus/test";
import { GitHubError } from "../github/github.ts";
import { GateError } from "./gates.ts";
import {
	DATA,
	GATE,
	addedGate,
	fakeMac,
	installedGates,
	runnerGates,
} from "./runner-gates-setup.ts";

const STUB_WORKER =
	'#!/bin/sh\necho "A Backyard gate never runs jobs." >&2\nexit 1\n';

describe("RunnerGates.add", () => {
	test("gives the gate a bin/ of hard links to the runner, with a stub that runs no job in place of Runner.Worker", async () => {
		const mac = fakeMac();
		const { gates } = await installedGates(mac);

		await gates.add("me/app");

		const { files } = mac.files;
		const shared = `${DATA}/runner/2.338.2/bin`;
		for (const name of ["Runner.Listener", "de/Runner.resources.dll"]) {
			expect(files.get(`${GATE}/bin/${name}`)).toBe(
				files.get(`${shared}/${name}`),
			);
		}
		expect(files.get(`${GATE}/bin/Runner.Worker`)).toEqual({
			text: STUB_WORKER,
			executable: true,
		});
		expect(files.has(`${GATE}/bin/Runner.Worker.dll`)).toBe(false);
		expect(await mac.files.readText(`${shared}/Runner.Worker`)).toBe(
			"worker 2.338.2",
		);
		expect(await mac.files.exists(`${GATE}/externals`)).toBe(false);
	});

	test("registers the gate with only the label backyard-gate, the token in the environment only", async () => {
		const mac = fakeMac();
		const { gates } = await installedGates(mac);

		await gates.add("me/app");

		expect(mac.github.calls).toEqual([
			{ method: "createRegistrationToken", args: ["me/app"] },
		]);
		expect(mac.processes.runs.at(-1)).toEqual({
			program: `${GATE}/bin/Runner.Listener`,
			args: [
				"configure",
				"--unattended",
				"--url",
				"https://github.com/me/app",
				"--name",
				"backyard-gate",
				"--no-default-labels",
				"--labels",
				"backyard-gate",
				"--disableupdate",
				"--work",
				"_work",
				"--replace",
			],
			options: {
				cwd: GATE,
				env: { ACTIONS_RUNNER_INPUT_TOKEN: "registration-token-1" },
			},
		});
		expect(await mac.files.exists(`${GATE}/.runner`)).toBe(true);
	});

	test("leaves a gate that is registered already as it is", async () => {
		const mac = fakeMac();
		const { gates } = await addedGate(mac);
		const runs = mac.processes.runs.length;

		await gates.add("me/app");

		expect(mac.github.calls).toHaveLength(1);
		expect(mac.processes.runs).toHaveLength(runs);
	});

	test("needs the runner installed first", async () => {
		const { gates } = runnerGates(fakeMac());

		await expect(gates.add("me/app")).rejects.toThrow(
			new GateError("The runner program is not installed yet"),
		);
	});

	test("a failed registration names the runner's last line, never the token, and leaves no folder", async () => {
		const mac = fakeMac();
		const { gates } = await installedGates(mac);
		mac.processes.onRun = () => ({
			code: 1,
			output:
				"# Authentication\nHttp response code: NotFound for registration-token-1\n",
		});

		await expect(gates.add("me/app")).rejects.toThrow(
			new GateError(
				"Registering the gate of me/app failed with exit code 1: Http response code: NotFound for ***",
			),
		);
		expect(await mac.files.exists(GATE)).toBe(false);
	});

	test("a registration token GitHub refuses leaves no folder", async () => {
		const mac = fakeMac();
		const { gates } = await installedGates(mac);
		const refused = new GitHubError("Forbidden", 403);
		mac.github.failNext("createRegistrationToken", refused);

		await expect(gates.add("me/app")).rejects.toBe(refused);
		expect(await mac.files.exists(GATE)).toBe(false);
	});

	test.each(["me", "me/app/x", "../app", "me/..", "me/.", "me/a b"])(
		"refuses %s, which is no repo name",
		async (repo) => {
			const mac = fakeMac();
			const { gates } = await installedGates(mac);

			await expect(gates.add(repo)).rejects.toThrow(
				new GateError(`${repo} is not a repo name like owner/name`),
			);
			expect(mac.github.calls).toEqual([]);
		},
	);
});

describe("RunnerGates.remove", () => {
	test("stops the gate, removes its registration with a remove token, and deletes its folder", async () => {
		const mac = fakeMac();
		const { gates, events } = await addedGate(mac);
		await gates.start("me/app");
		const listener = mac.processes.last;

		await gates.remove("me/app");

		expect(listener.stopped).toBe(true);
		expect(events.at(-1)).toEqual({ repo: "me/app", state: "offline" });
		expect(mac.github.calls.at(-1)).toEqual({
			method: "createRemoveToken",
			args: ["me/app"],
		});
		expect(mac.processes.runs.at(-1)).toEqual({
			program: `${GATE}/bin/Runner.Listener`,
			args: ["remove", "--unattended"],
			options: {
				cwd: GATE,
				env: { ACTIONS_RUNNER_INPUT_TOKEN: "remove-token-2" },
			},
		});
		expect(await mac.files.exists(GATE)).toBe(false);
		expect(await mac.files.exists(`${DATA}/runner/2.338.2/bin`)).toBe(true);
	});

	test("keeps the folder when the removal fails, so it can be tried again", async () => {
		const mac = fakeMac();
		const { gates } = await addedGate(mac);
		mac.processes.onRun = () => ({ code: 1, output: "Failed: Forbidden\n" });

		await expect(gates.remove("me/app")).rejects.toThrow(
			new GateError(
				"Removing the gate of me/app failed with exit code 1: Failed: Forbidden",
			),
		);
		expect(await mac.files.exists(`${GATE}/.runner`)).toBe(true);
	});

	test("a repo without a gate is no error", async () => {
		const mac = fakeMac();
		const { gates } = await installedGates(mac);

		await gates.remove("me/app");

		expect(mac.github.calls).toEqual([]);
	});
});
