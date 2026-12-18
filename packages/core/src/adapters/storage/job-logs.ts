import { lstat, mkdir, open, readdir, unlink } from "node:fs/promises";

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
	 * The whole lines of a job's log from byte `from` on, at most about one
	 * read's worth, and the byte the next read starts at. A line still being
	 * written waits for the next read. No lines for a log not written yet.
	 * Throws when `jobName` is no plain file name.
	 */
	read(jobName: string, from: number): Promise<LogLines>;
	/**
	 * Deletes the log files last written before `cutoff` and answers their
	 * paths, so the history can forget them.
	 */
	deleteOlderThan(cutoff: Date): Promise<string[]>;
}

/** Lines of a job's log, as `read` answers them. */
export interface LogLines {
	/** Without their line ends. */
	lines: string[];
	/** The byte after the last line, where the next read starts. */
	next: number;
}

export interface JobLogsOptions {
	/** The most bytes one `read` answers. Default 1 MB. */
	maxReadBytes?: number;
}

/** The most bytes one `read` answers, unless the options say otherwise. */
export const MAX_READ_BYTES = 1024 * 1024;

const NEWLINE = 0x0a;

/** The log files in one folder. */
class FolderJobLogs implements JobLogs {
	readonly #folder: string;
	readonly #maxReadBytes: number;

	constructor(
		folder: string,
		{ maxReadBytes = MAX_READ_BYTES }: JobLogsOptions,
	) {
		this.#folder = folder;
		this.#maxReadBytes = maxReadBytes;
	}

	async logFile(jobName: string): Promise<string> {
		const path = this.#path(jobName);
		await mkdir(this.#folder, { recursive: true });
		return path;
	}

	async read(jobName: string, from: number): Promise<LogLines> {
		const file = await open(this.#path(jobName)).catch(ifGone(undefined));
		if (!file) return { lines: [], next: from };
		try {
			const buffer = Buffer.alloc(this.#maxReadBytes);
			const { bytesRead } = await file.read(buffer, 0, buffer.length, from);
			return wholeLines(buffer.subarray(0, bytesRead), from, buffer.length);
		} finally {
			await file.close();
		}
	}

	/** The path of a job's log; throws when `jobName` is no plain file name. */
	#path(jobName: string): string {
		if (!/^[\w.-]+$/.test(jobName) || /^\.+$/.test(jobName)) {
			throw new Error(`${JSON.stringify(jobName)} is not a job name`);
		}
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
export function jobLogs(
	dataFolder: string,
	options: JobLogsOptions = {},
): JobLogs {
	return new FolderJobLogs(`${dataFolder}/logs`, options);
}

/**
 * The whole lines in `bytes`, read at byte `from`. When a read of
 * `maxBytes` holds no line end, it is a piece of a long line: it counts as
 * a line, up to its last whole character, so the next read gets on.
 */
export function wholeLines(
	bytes: Buffer,
	from: number,
	maxBytes: number,
): LogLines {
	const end = bytes.lastIndexOf(NEWLINE) + 1;
	if (end === 0 && bytes.length === maxBytes) {
		const piece = bytes.subarray(0, wholeCharactersEnd(bytes));
		return { lines: [piece.toString("utf8")], next: from + piece.length };
	}
	const lines = bytes.subarray(0, end).toString("utf8").split("\n");
	lines.pop();
	return { lines, next: from + end };
}

/**
 * Where `bytes` ends without its last UTF-8 character cut in two: before
 * that character when some of its bytes are missing. Never at 0, so a read
 * always gets on, even through bytes that are no UTF-8.
 */
function wholeCharactersEnd(bytes: Buffer): number {
	let start = bytes.length - 1;
	while (
		start > 0 &&
		bytes.length - start < 4 &&
		isContinuation(bytes[start])
	) {
		start -= 1;
	}
	const whole = start + utf8Length(bytes[start]) <= bytes.length;
	return whole || start === 0 ? bytes.length : start;
}

/** Whether `byte` continues a UTF-8 character rather than starting one. */
function isContinuation(byte: number | undefined): boolean {
	return byte !== undefined && (byte & 0b1100_0000) === 0b1000_0000;
}

/** How many bytes the UTF-8 character that starts with `lead` has. */
function utf8Length(lead = 0): number {
	if (lead >= 0b1111_0000) return 4;
	if (lead >= 0b1110_0000) return 3;
	if (lead >= 0b1100_0000) return 2;
	return 1;
}

/** For `.catch`: answers `value` when the file or folder does not exist. */
function ifGone<T>(value: T) {
	return (error: NodeJS.ErrnoException): T => {
		if (error.code === "ENOENT") return value;
		throw error;
	};
}
