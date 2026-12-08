/**
 * What the tests of `RunnerGates` share: gates on a fake Mac, whose runner
 * program registers and removes a gate by writing and deleting its
 * `.runner` and `.credentials`, as the real one does.
 */
import { FakeGitHub } from "../github/fake.ts";
import {
	type FakeRun,
	FakeFiles,
	FakeProcesses,
	FakeReleases,
	unpackRunner,
} from "./fake-host.ts";
import type { GateEvent } from "./gates.ts";
import type { CommandResult } from "./processes.ts";
import { RunnerGates, type RunnerGatesOptions } from "./runner-gates.ts";

export const DATA = "/data";
/** The gate folder of `me/app`. */
export const GATE = "/data/gates/me/app";

export function fakeMac() {
	const files = new FakeFiles();
	const processes = new FakeProcesses();
	const releases = new FakeReleases(files);
	const github = new FakeGitHub();
	processes.onRun = (run) => runProgram(files, run);
	return { files, processes, releases, github };
}

type FakeMac = ReturnType<typeof fakeMac>;

/** Gates on the fake Mac, and every event they report. */
export function runnerGates(
	mac: FakeMac,
	options: Partial<RunnerGatesOptions> = {},
) {
	const gates = new RunnerGates({
		dataFolder: DATA,
		...mac,
		restartDelayMs: 0,
		...options,
	});
	const events: GateEvent[] = [];
	gates.onEvent((event) => events.push(event));
	return { gates, events };
}

/** Gates with runner 2.338.2 installed. */
export async function installedGates(
	mac: FakeMac,
	options: Partial<RunnerGatesOptions> = {},
) {
	const setup = runnerGates(mac, options);
	await setup.gates.install("2.338.2");
	return setup;
}

/** Gates with runner 2.338.2 installed and `me/app`'s gate added. */
export async function addedGate(
	mac: FakeMac,
	options: Partial<RunnerGatesOptions> = {},
) {
	const setup = await installedGates(mac, options);
	await setup.gates.add("me/app");
	return setup;
}

async function runProgram(
	files: FakeFiles,
	{ program, args, options }: FakeRun,
): Promise<CommandResult> {
	if (program === "tar") await unpackRunner(files, args);
	else if (args[0] === "configure") {
		await files.writeText(`${options.cwd}/.runner`, '{"agentId": 12}');
		await files.writeText(`${options.cwd}/.credentials`, "{}");
	} else if (args[0] === "remove") {
		await files.remove(`${options.cwd}/.runner`);
		await files.remove(`${options.cwd}/.credentials`);
	}
	return { code: 0, output: "" };
}
