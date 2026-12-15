import {
	access,
	mkdir,
	mkdtemp,
	readFile,
	rm,
	writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, test } from "vite-plus/test";
import { FakeKeepAwake } from "../adapters/keep-awake/fake.ts";
import { memoryLoginItem } from "../adapters/login-item/login-item.ts";
import type { Encryption } from "../adapters/storage/tokens.ts";
import { openAdapters } from "./open-adapters.ts";

/** Stands in for Electron's `safeStorage`: "encrypts" by reversing the bytes. */
const reversing: Encryption = {
	encryptString: (plainText) => Buffer.from(plainText).reverse(),
	decryptString: (encrypted) => Buffer.from(encrypted).reverse().toString(),
};

let dataFolder: string;

beforeEach(async () => {
	dataFolder = await mkdtemp(join(tmpdir(), "backyard-adapters-"));
});

afterEach(async () => {
	await rm(dataFolder, { recursive: true, force: true });
});

describe("openAdapters", () => {
	test("keeps the settings, the repo list and the history in the data folder", async () => {
		const adapters = openAdapters({
			dataFolder,
			encryption: reversing,
			loginItem: memoryLoginItem(),
			keepAwake: new FakeKeepAwake(),
			quitApp: () => undefined,
		});

		await adapters.repos.save({
			repos: [{ name: "me/app", paused: false, dockerAccess: false }],
		});
		await adapters.settings.save((await adapters.settings.load()).value);

		expect(await readFile(join(dataFolder, "repos.json"), "utf8")).toContain(
			"me/app",
		);
		await access(join(dataFolder, "settings.json"));
		await access(join(dataFolder, "history.sqlite"));
	});

	test("keeps the tokens in the data folder, encrypted with the encryption passed in", async () => {
		const { tokens } = openAdapters({
			dataFolder,
			encryption: reversing,
			loginItem: memoryLoginItem(),
			keepAwake: new FakeKeepAwake(),
			quitApp: () => undefined,
		});

		await tokens.set("app", "github_pat_secret");

		expect(await tokens.get("app")).toBe("github_pat_secret");
		const stored = await readFile(join(dataFolder, "tokens.json"), "utf8");
		expect(stored).not.toContain("github_pat_secret");
		expect(stored).toContain(
			Buffer.from("terces_tap_buhtig").toString("base64"),
		);
	});

	test("the GitHub adapter says so when no app token is set, before it calls GitHub", async () => {
		const { github } = openAdapters({
			dataFolder,
			encryption: reversing,
			loginItem: memoryLoginItem(),
			keepAwake: new FakeKeepAwake(),
			quitApp: () => undefined,
		});

		await expect(github.createRegistrationToken("me/app")).rejects.toThrow(
			"No GitHub token is set",
		);
	});

	test("the gates keep their folders in the data folder", async () => {
		const gate = join(dataFolder, "gates", "me", "app");
		await mkdir(gate, { recursive: true });
		await writeFile(join(gate, ".runner"), "{}");
		// Above the highest PID of macOS and Linux, so no process has it.
		await writeFile(join(gate, "listener.pid"), "99999999");
		const { gates } = openAdapters({
			dataFolder,
			encryption: reversing,
			loginItem: memoryLoginItem(),
			keepAwake: new FakeKeepAwake(),
			quitApp: () => undefined,
		});

		await gates.stopLeftovers();

		await expect(access(join(gate, "listener.pid"))).rejects.toThrow();
	});

	test("keeps the job logs in the data folder", async () => {
		const { jobLogs } = openAdapters({
			dataFolder,
			encryption: reversing,
			loginItem: memoryLoginItem(),
			keepAwake: new FakeKeepAwake(),
			quitApp: () => undefined,
		});

		expect(await jobLogs.logFile("backyard-job-1")).toBe(
			join(dataFolder, "logs", "backyard-job-1.log"),
		);
	});

	test("keeps the job folders in the data folder", async () => {
		const { jobFolders } = openAdapters({
			dataFolder,
			encryption: reversing,
			loginItem: memoryLoginItem(),
			keepAwake: new FakeKeepAwake(),
			quitApp: () => undefined,
		});

		expect(await jobFolders.create("backyard-0a1b2c3d")).toBe(
			join(dataFolder, "job-folders", "backyard-0a1b2c3d"),
		);
	});
});
