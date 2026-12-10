import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, test } from "vite-plus/test";
import {
	makeDataFolder,
	removeDataFolder,
	reuseDataFolder,
} from "../data-folder.ts";

let parent: string;

beforeEach(() => {
	// /tmp, as the check uses: the user's temp folder leaves too little of
	// the 103 bytes macOS allows a socket path.
	parent = mkdtempSync("/tmp/app-check-test-");
});

afterEach(() => {
	rmSync(parent, { recursive: true, force: true });
});

describe("makeDataFolder", () => {
	test("makes a folder of mine only, with a repos.json that lists no repo", () => {
		const folder = makeDataFolder(parent);

		expect(statSync(folder.path).mode & 0o777).toBe(0o700);
		expect(
			JSON.parse(readFileSync(join(folder.path, "repos.json"), "utf8")),
		).toEqual({ repos: [] });
		expect(folder.socket).toBe(join(folder.path, "backyard.sock"));
		expect(folder.made).toBe(true);
	});

	test("refuses a folder whose socket path macOS cannot hold", () => {
		const deep = join(parent, "x".repeat(100));
		mkdirSync(deep);

		expect(() => makeDataFolder(deep)).toThrow(
			/bytes long; macOS allows at most 103/,
		);
	});
});

describe("reuseDataFolder", () => {
	test("takes a folder an earlier run made, and will not remove it", () => {
		const made = makeDataFolder(parent);

		const reused = reuseDataFolder(made.path);
		removeDataFolder(reused);

		expect(reused).toEqual({ ...made, made: false });
		expect(existsSync(made.path)).toBe(true);
	});

	test("refuses a relative path", () => {
		expect(() => reuseDataFolder("backyard")).toThrow(/absolute path/);
	});

	test("refuses a folder the check did not make", () => {
		expect(() => reuseDataFolder(parent)).toThrow(/not a folder that/);
	});

	test("refuses a folder whose repos.json lists a repo", () => {
		const made = makeDataFolder(parent);
		const repos = {
			repos: [{ name: "me/app", paused: false, dockerAccess: false }],
		};
		writeFileSync(join(made.path, "repos.json"), JSON.stringify(repos));

		expect(() => reuseDataFolder(made.path)).toThrow(/lists me\/app/);
	});
});

describe("removeDataFolder", () => {
	test("removes a folder it made, with what the app put in it", () => {
		const folder = makeDataFolder(parent);
		mkdirSync(join(folder.path, "electron"));

		removeDataFolder(folder);

		expect(existsSync(folder.path)).toBe(false);
	});

	test("leaves a folder alone that has no marker", () => {
		removeDataFolder({ path: parent, socket: "", made: true });

		expect(existsSync(parent)).toBe(true);
	});
});
