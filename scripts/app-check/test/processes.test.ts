import { describe, expect, test } from "vite-plus/test";
import {
	findAppProcess,
	leftoversOf,
	parseProcessTable,
	type ProcessInfo,
	stillRunning,
} from "../processes.ts";

const ELECTRON = "/repo/node_modules/electron/dist/Electron.app/Contents";

/** A run of `bun run app:dev` in group 100, as `ps` lists it. */
const RUN: ProcessInfo[] = [
	{ pid: 1, ppid: 0, pgid: 1, command: "/sbin/launchd" },
	{ pid: 50, ppid: 1, pgid: 50, command: "-zsh" },
	{
		pid: 60,
		ppid: 50,
		pgid: 60,
		command: "bun run app:check --data-folder /tmp/f",
	},
	{
		pid: 61,
		ppid: 60,
		pgid: 60,
		command: "bun scripts/app-check/app-check.ts",
	},
	{ pid: 100, ppid: 61, pgid: 100, command: "bun run app:dev" },
	{
		pid: 101,
		ppid: 100,
		pgid: 100,
		command: "/bin/bash -c install-electron && electron-vite dev",
	},
	{
		pid: 102,
		ppid: 101,
		pgid: 100,
		command: "node /repo/node_modules/.bin/electron-vite dev",
	},
	{ pid: 103, ppid: 102, pgid: 100, command: `${ELECTRON}/MacOS/Electron .` },
	{
		pid: 104,
		ppid: 103,
		pgid: 100,
		command: `${ELECTRON}/Frameworks/Electron Helper.app/Contents/MacOS/Electron Helper --type=gpu-process`,
	},
	{
		pid: 105,
		ppid: 103,
		pgid: 100,
		command: `${ELECTRON}/MacOS/Electron -e watchdog`,
	},
	{
		pid: 200,
		ppid: 1,
		pgid: 200,
		command: "/tmp/f/gates/me/app/bin/Runner.Listener run",
	},
	{
		pid: 300,
		ppid: 1,
		pgid: 300,
		command: "/Applications/Slack.app/Contents/MacOS/Slack",
	},
];

describe("parseProcessTable", () => {
	test("reads pid, parent, group and the whole command line", () => {
		const output = [
			"    1     0     1 /sbin/launchd",
			"  103   102   100 /a b/Electron.app/Contents/MacOS/Electron .",
			"",
		].join("\n");

		expect(parseProcessTable(output)).toEqual([
			{ pid: 1, ppid: 0, pgid: 1, command: "/sbin/launchd" },
			{
				pid: 103,
				ppid: 102,
				pgid: 100,
				command: "/a b/Electron.app/Contents/MacOS/Electron .",
			},
		]);
	});
});

describe("findAppProcess", () => {
	test("finds Electron's main process, not its helpers or the watchdogs", () => {
		expect(findAppProcess(RUN, 100)?.pid).toBe(103);
	});

	test("finds nothing while electron-vite still builds", () => {
		const building = RUN.filter((info) => info.pid < 103);

		expect(findAppProcess(building, 100)).toBeUndefined();
	});
});

describe("leftoversOf", () => {
	test("lists the app's group and what names its data folder, not the check", () => {
		const left = leftoversOf(RUN, {
			group: 100,
			dataFolder: "/tmp/f",
			checker: 61,
		});

		expect(left.map((info) => info.pid)).toEqual([
			100, 101, 102, 103, 104, 105, 200,
		]);
	});
});

describe("stillRunning", () => {
	const app = { pid: 103, ppid: 102, pgid: 100, command: "Electron ." };

	test("finds the process while it runs as itself", () => {
		expect(stillRunning([app], app)).toEqual(app);
	});

	test("does not take another program that got its PID", () => {
		const other = { ...app, pgid: 400, command: "/usr/bin/other" };

		expect(stillRunning([other], app)).toBeUndefined();
	});
});
