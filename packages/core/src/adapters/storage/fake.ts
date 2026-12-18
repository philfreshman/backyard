import type { JobFolders } from "./job-folders.ts";
import type { LogCopy, LogCopyResult } from "./job-log-copy.ts";
import {
	type JobLogs,
	type JobLogsOptions,
	type LogLines,
	MAX_READ_BYTES,
	wholeLines,
} from "./job-logs.ts";
import type { Loaded, Store } from "./store.ts";
import type { TokenName, Tokens } from "./tokens.ts";

/**
 * A store in memory, for tests of the code that uses the settings or the
 * repo list. A test checks what the code under test saved through `value`.
 */
export class MemoryStore<Value> implements Store<Value> {
	/** What was saved last, or the starting value. */
	value: Value;

	constructor(value: Value) {
		this.value = structuredClone(value);
	}

	async load(): Promise<Loaded<Value>> {
		return { value: structuredClone(this.value) };
	}

	async save(value: Value): Promise<void> {
		this.value = structuredClone(value);
	}
}

/**
 * Tokens in memory, unencrypted, for tests of the code that uses them. A test
 * checks what the code under test set through `tokens`.
 */
export class MemoryTokens implements Tokens {
	readonly tokens: Map<TokenName, string>;

	constructor(tokens: Partial<Record<TokenName, string>> = {}) {
		this.tokens = new Map(Object.entries(tokens) as Array<[TokenName, string]>);
	}

	async get(name: TokenName): Promise<string | undefined> {
		return this.tokens.get(name);
	}

	async set(name: TokenName, token: string): Promise<void> {
		this.tokens.set(name, token);
	}

	async delete(name: TokenName): Promise<void> {
		this.tokens.delete(name);
	}
}

/** What a test sees of a log copy the code under test started. */
interface FakeCopy {
	logFile: string;
	record: string | undefined;
	finished: boolean;
}

/**
 * Job folders in memory, for tests of the job loop. A test sets a folder's
 * size through `sizes` and what each log copy answers through
 * `skippedPages`, and checks the copies through `copies`.
 */
export class FakeJobFolders implements JobFolders {
	readonly folders = new Set<string>();
	readonly sizes = new Map<string, number>();
	readonly copies = new Map<string, FakeCopy>();
	skippedPages = 0;

	async create(name: string): Promise<string> {
		if (this.folders.has(name)) throw new Error(`${name} exists already`);
		this.folders.add(name);
		return `/data/job-folders/${name}`;
	}

	async remove(name: string): Promise<void> {
		this.folders.delete(name);
		this.sizes.delete(name);
	}

	async removeLeftovers(running: ReadonlySet<string>): Promise<string[]> {
		const left = [...this.folders].filter((name) => !running.has(name));
		for (const name of left) {
			this.folders.delete(name);
			this.sizes.delete(name);
		}
		return left;
	}

	async size(name: string): Promise<number> {
		return this.sizes.get(name) ?? 0;
	}

	copyLog(name: string, logFile: string): LogCopy {
		const copy: FakeCopy = { logFile, record: undefined, finished: false };
		this.copies.set(name, copy);
		const result: LogCopyResult = {
			bytes: 0,
			skippedPages: this.skippedPages,
			truncated: false,
			refused: false,
		};
		return {
			setJobRecord: (id) => {
				copy.record ??= id;
			},
			finish: async () => {
				copy.finished = true;
				return result;
			},
		};
	}
}

/**
 * Job log files in memory, for tests of the job loop and the messages. A
 * test sets the paths `deleteOlderThan` answers through `old`, and the
 * text `read` reads through `written`, which it reads as the real job logs
 * read their files.
 */
export class FakeJobLogs implements JobLogs {
	old: string[] = [];
	/** Each job's log so far, by job name. */
	readonly written = new Map<string, string>();
	readonly #maxReadBytes: number;

	constructor({ maxReadBytes = MAX_READ_BYTES }: JobLogsOptions = {}) {
		this.#maxReadBytes = maxReadBytes;
	}

	async logFile(jobName: string): Promise<string> {
		return `/data/logs/${jobName}.log`;
	}

	async read(jobName: string, from: number): Promise<LogLines> {
		const max = this.#maxReadBytes;
		const log = Buffer.from(this.written.get(jobName) ?? "");
		return wholeLines(log.subarray(from, from + max), from, max);
	}

	async deleteOlderThan(): Promise<string[]> {
		return this.old.splice(0);
	}
}
