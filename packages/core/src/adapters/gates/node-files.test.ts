import {
	mkdir,
	mkdtemp,
	readFile,
	rm,
	stat,
	symlink,
	writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, test } from "vite-plus/test";
import { NodeFiles } from "./node-files.ts";

let folder: string;
const files = new NodeFiles();

beforeEach(async () => {
	folder = await mkdtemp(join(tmpdir(), "backyard-files-"));
});

afterEach(async () => {
	await rm(folder, { recursive: true, force: true });
});

/** A small runner install: a program, a library and a folder. */
async function install(): Promise<string> {
	const bin = join(folder, "runner", "bin");
	await mkdir(join(bin, "de"), { recursive: true });
	await writeFile(join(bin, "Runner.Listener"), "listener", { mode: 0o755 });
	await writeFile(join(bin, "Runner.Worker"), "worker", { mode: 0o755 });
	await writeFile(join(bin, "de", "Runner.resources.dll"), "resources");
	return bin;
}

describe("NodeFiles.linkTree", () => {
	test("hard-links every file and keeps the folders", async () => {
		const bin = await install();
		const gate = join(folder, "gate", "bin");

		await files.linkTree(bin, gate);

		for (const name of ["Runner.Listener", "de/Runner.resources.dll"]) {
			const [shared, linked] = await Promise.all([
				stat(join(bin, name)),
				stat(join(gate, name)),
			]);
			expect(linked.ino).toBe(shared.ino);
			expect(linked.nlink).toBe(2);
		}
		expect((await stat(join(gate, "Runner.Listener"))).mode & 0o777).toBe(
			0o755,
		);
	});

	test("refuses a symlink", async () => {
		const bin = await install();
		await symlink("/etc/hosts", join(bin, "hosts"));

		await expect(files.linkTree(bin, join(folder, "gate"))).rejects.toThrow(
			/hosts/,
		);
	});
});

describe("NodeFiles.writeText", () => {
	test("replaces a hard-linked file, so its other name keeps its content", async () => {
		const bin = await install();
		const gate = join(folder, "gate", "bin");
		await files.linkTree(bin, gate);

		await files.writeText(join(gate, "Runner.Worker"), "#!/bin/sh\nexit 1\n", {
			executable: true,
		});

		expect(await readFile(join(bin, "Runner.Worker"), "utf8")).toBe("worker");
		expect(await files.readText(join(gate, "Runner.Worker"))).toBe(
			"#!/bin/sh\nexit 1\n",
		);
		expect((await stat(join(gate, "Runner.Worker"))).mode & 0o777).toBe(0o755);
	});

	test("makes the folders the file is in", async () => {
		const path = join(folder, "gates", "me", "app", "listener.pid");

		await files.writeText(path, "42");

		expect(await files.readText(path)).toBe("42");
		expect((await stat(path)).mode & 0o111).toBe(0);
	});

	test("writes made at the same time each leave a whole file, and no temp file", async () => {
		const path = join(folder, "settings.json");
		const texts = ["a", "b", "c", "d"].map((letter) => letter.repeat(1 << 20));

		await Promise.all(texts.map((text) => files.writeText(path, text)));

		expect(texts).toContain(await files.readText(path));
		expect(await files.list(folder)).toEqual(["settings.json"]);
	});
});

describe("NodeFiles, reading", () => {
	test("a file or folder that does not exist", async () => {
		const missing = join(folder, "missing");

		expect(await files.exists(missing)).toBe(false);
		expect(await files.readText(missing)).toBeUndefined();
		expect(await files.list(missing)).toEqual([]);
	});

	test("a file has no names in it, such as the .DS_Store Finder writes", async () => {
		const path = join(folder, ".DS_Store");
		await writeFile(path, "finder");

		expect(await files.list(path)).toEqual([]);
	});

	test("lists a folder and tells what exists", async () => {
		const bin = await install();

		expect((await files.list(bin)).sort()).toEqual([
			"Runner.Listener",
			"Runner.Worker",
			"de",
		]);
		expect(await files.exists(join(bin, "de"))).toBe(true);
	});

	test("sha256 hashes a file's content", async () => {
		const path = join(folder, "abc");
		await writeFile(path, "abc");

		expect(await files.sha256(path)).toBe(
			"ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad",
		);
	});
});

describe("NodeFiles, moving and removing", () => {
	test("rename moves a folder", async () => {
		const bin = await install();

		await files.rename(bin, join(folder, "bin"));

		expect(await files.exists(bin)).toBe(false);
		expect(await files.list(join(folder, "bin"))).toHaveLength(3);
	});

	test("remove removes a folder with all it holds, and is no error when it is gone", async () => {
		const bin = await install();

		await files.remove(bin);
		await files.remove(bin);

		expect(await files.exists(bin)).toBe(false);
	});
});
