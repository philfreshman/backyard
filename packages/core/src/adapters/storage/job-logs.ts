import { lstat, mkdir, readdir, unlink } from "node:fs/promises";

/**
 * The jobs' log files, one per job, which the app copies each job's log
 * into while it runs. The history keeps their paths.
 */
export interface JobLogs {
	/**
	 * The path to write a job's log to. The folder it is in exists. Throws
	 * when `jobName`, such as the job container's name, is no plain file
	 * name.
	 */
	logFile(jobName: string): Promise<string>;
	/**
	 * Deletes the log files last written before `cutoff` and answers their
	 * paths, so the history can forget them.
	 */
	deleteOlderThan(cutoff: Date): Promise<string[]>;
}

/** The log files in one folder. */
class FolderJobLogs implements JobLogs {
	readonly #folder: string;

	constructor(folder: string) {
		this.#folder = folder;
	}

	async logFile(jobName: string): Promise<string> {
		if (!/^[\w.-]+$/.test(jobName) || /^\.+$/.test(jobName)) {
			throw new Error(`${JSON.stringify(jobName)} is not a job name`);
		}
		await mkdir(this.#folder, { recursive: true });
		return `${this.#folder}/${jobName}.log`;
	}

	async deleteOlderThan(cutoff: Date): Promise<string[]> {
		const deleted: string[] = [];
		for (const path of await this.#logs()) {
			// A log already gone, deleted by hand, is no error.
			const written = await lstat(path).catch(ifGone(undefined));
			if (written && written.mtime < cutoff) {
				await unlink(path).catch(ifGone(undefined));
				deleted.push(path);
			}
		}
		return deleted;
	}

	/** The paths of the log files in the folder; none when there is no folder. */
	async #logs(): Promise<string[]> {
		const entries = await readdir(this.#folder, { withFileTypes: true }).catch(
			ifGone([]),
		);
		return entries
			.filter((entry) => entry.isFile() && entry.name.endsWith(".log"))
			.map((entry) => `${this.#folder}/${entry.name}`);
	}
}

/** The log files in `logs/` in the data folder. */
export function jobLogs(dataFolder: string): JobLogs {
	return new FolderJobLogs(`${dataFolder}/logs`);
}

/** For `.catch`: answers `value` when the file or folder does not exist. */
function ifGone<T>(value: T) {
	return (error: NodeJS.ErrnoException): T => {
		if (error.code === "ENOENT") return value;
		throw error;
	};
}
