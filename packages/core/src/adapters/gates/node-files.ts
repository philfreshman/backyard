import { createHash, randomUUID } from "node:crypto";
import { createReadStream } from "node:fs";
import {
	access,
	link,
	mkdir,
	readdir,
	open,
	readFile,
	rename,
	rm,
} from "node:fs/promises";
import { dirname, join } from "node:path";
import type { Files } from "./files.ts";

/** The gates adapter's files, with `node:fs`. */
export class NodeFiles implements Files {
	async exists(path: string): Promise<boolean> {
		return access(path).then(
			() => true,
			() => false,
		);
	}

	async list(folder: string): Promise<string[]> {
		// A file in place of the folder answers ENOTDIR.
		return readdir(folder).catch(ifMissing([], "ENOTDIR"));
	}

	async readText(path: string): Promise<string | undefined> {
		return readFile(path, "utf8").catch(ifMissing(undefined));
	}

	async writeText(
		path: string,
		text: string,
		options: { executable?: boolean } = {},
	): Promise<void> {
		await mkdir(dirname(path), { recursive: true });
		// A new file renamed over the old name, so a hard link to the old
		// file is never written through. Its own name lets two writes run at
		// once, and flushing it to disk before the rename means even a power
		// loss leaves the old file or the new one, never part of one.
		const fresh = `${path}.${randomUUID()}.new`;
		try {
			await writeFlushed(fresh, text, options.executable ? 0o755 : 0o644);
			await rename(fresh, path);
		} catch (error) {
			await rm(fresh, { force: true });
			throw error;
		}
	}

	async makeFolder(path: string): Promise<void> {
		await mkdir(path, { recursive: true });
	}

	async linkTree(from: string, to: string): Promise<void> {
		await mkdir(to, { recursive: true });
		for (const entry of await readdir(from, { withFileTypes: true })) {
			const source = join(from, entry.name);
			const target = join(to, entry.name);
			if (entry.isDirectory()) await this.linkTree(source, target);
			else if (entry.isFile()) await link(source, target);
			else throw new Error(`${source} is neither a file nor a folder`);
		}
	}

	async rename(from: string, to: string): Promise<void> {
		await rename(from, to);
	}

	async remove(path: string): Promise<void> {
		await rm(path, { recursive: true, force: true });
	}

	async sha256(path: string): Promise<string> {
		const hash = createHash("sha256");
		for await (const chunk of createReadStream(path)) hash.update(chunk);
		return hash.digest("hex");
	}
}

/** Writes a new file and waits until its content is on the disk. */
async function writeFlushed(
	path: string,
	text: string,
	mode: number,
): Promise<void> {
	const file = await open(path, "wx", mode);
	try {
		await file.writeFile(text);
		await file.sync();
	} finally {
		await file.close();
	}
}

/**
 * For `.catch`: answers `value` when the file or folder does not exist, or
 * the error has one of the other `codes`.
 */
function ifMissing<T>(value: T, ...codes: string[]) {
	return (error: NodeJS.ErrnoException): T => {
		if (error.code === "ENOENT" || codes.includes(error.code ?? "")) {
			return value;
		}
		throw error;
	};
}
