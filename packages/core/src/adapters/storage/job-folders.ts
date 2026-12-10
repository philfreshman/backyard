import type { Dirent } from "node:fs";
import { lstat, mkdir, opendir, readdir, rm } from "node:fs/promises";
import { join } from "node:path";
import {
	copyJobLog,
	type LogCopy,
	type LogCopyOptions,
} from "./job-log-copy.ts";

/**
 * The jobs' `_diag` folders: one fresh folder of the Mac per job container,
 * mounted at the runner's `_diag` folder, where the runner writes the job's
 * log (see "Where the data comes from" in docs/storage.md and "Security" in
 * docs/security.md).
 * The job can write anything there, so the app reads it as untrusted.
 */
export interface JobFolders {
	/**
	 * Makes the job's empty folder and answers its absolute path. Throws when
	 * the folder exists already, so a job never gets another job's files, and
	 * when `name` is not a job container's name (`backyard-…`).
	 */
	create(name: string): Promise<string>;
	/** Deletes the job's folder. A folder that is gone already is no error. */
	remove(name: string): Promise<void>;
	/**
	 * Deletes the folder of every job not in `running`, left behind by a crash
	 * or a hard shutdown, and answers their names. Leaves everything that is
	 * not a job's folder, such as Finder's `.DS_Store`.
	 */
	removeLeftovers(running: ReadonlySet<string>): Promise<string[]>;
	/**
	 * The bytes in the job's folder, without following links. A folder with
	 * more entries than the app looks at counts as over any limit.
	 */
	size(name: string): Promise<number>;
	/**
	 * Starts copying the job's log from its folder into `logFile`, while the
	 * job runs (see `copyJobLog`).
	 */
	copyLog(name: string, logFile: string, options: LogCopyOptions): LogCopy;
}

export interface JobFoldersOptions {
	/** Entries `size` looks at, at most. Default 100,000. */
	maxEntries?: number;
}

/** A job container's name, as the app gives it. */
const JOB_NAME = /^backyard-[\w-]+$/;

/** The job folders in `job-folders/` in the data folder. */
export function jobFolders(
	dataFolder: string,
	options: JobFoldersOptions = {},
): JobFolders {
	return new FolderJobFolders(
		join(dataFolder, "job-folders"),
		options.maxEntries ?? 100_000,
	);
}

/**
 * The entries of a folder, read one by one; none when the job has deleted it
 * since it was listed.
 */
async function openFolder(
	path: string,
): Promise<AsyncIterable<Dirent> | Iterable<Dirent>> {
	return opendir(path).catch((error: NodeJS.ErrnoException) => {
		if (error.code === "ENOENT") return [];
		throw error;
	});
}

class FolderJobFolders implements JobFolders {
	readonly #folder: string;
	readonly #maxEntries: number;

	constructor(folder: string, maxEntries: number) {
		this.#folder = folder;
		this.#maxEntries = maxEntries;
	}

	async create(name: string): Promise<string> {
		const path = this.#path(name);
		await mkdir(this.#folder, { recursive: true });
		// Not recursive: a folder that exists already is an error.
		await mkdir(path);
		return path;
	}

	async remove(name: string): Promise<void> {
		// `rm` deletes a link inside the folder, never what it points to.
		await rm(this.#path(name), { recursive: true, force: true });
	}

	async removeLeftovers(running: ReadonlySet<string>): Promise<string[]> {
		const entries = await readdir(this.#folder, { withFileTypes: true }).catch(
			(error: NodeJS.ErrnoException) => {
				if (error.code === "ENOENT") return [];
				throw error;
			},
		);
		const left = entries
			.filter((entry) => entry.isDirectory() && JOB_NAME.test(entry.name))
			.map((entry) => entry.name)
			.filter((name) => !running.has(name));
		for (const name of left) await this.remove(name);
		return left;
	}

	async size(name: string): Promise<number> {
		let bytes = 0;
		let entries = 0;
		const folders = [this.#path(name)];
		for (let folder = folders.pop(); folder; folder = folders.pop()) {
			for await (const entry of await openFolder(folder)) {
				entries += 1;
				if (entries > this.#maxEntries) return Number.POSITIVE_INFINITY;
				const path = join(folder, entry.name);
				// `Dirent` tells a link from a folder without following it.
				if (entry.isDirectory()) folders.push(path);
				else bytes += (await lstat(path).catch(() => ({ size: 0 }))).size;
			}
		}
		return bytes;
	}

	copyLog(name: string, logFile: string, options: LogCopyOptions): LogCopy {
		return copyJobLog(this.#path(name), logFile, options);
	}

	#path(name: string): string {
		if (!JOB_NAME.test(name)) {
			throw new Error(`${JSON.stringify(name)} is not a job name`);
		}
		return join(this.#folder, name);
	}
}
