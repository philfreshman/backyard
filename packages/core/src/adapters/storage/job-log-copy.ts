import { constants } from "node:fs";
import { type FileHandle, lstat, open, opendir } from "node:fs/promises";
import { join } from "node:path";

export interface LogCopyOptions {
	/** The copy stops at this many bytes, with a line that says so. */
	maxBytes: number;
	/** Pages opened per job, at most; the rest are counted. Default 500. */
	maxPages?: number;
	/** How often to look for new pages and new lines. Default 200 ms. */
	intervalMs?: number;
	/** Entries of the pages folder looked at per look, at most. Default 10,000. */
	maxEntries?: number;
}

/** A copy of a job's log in progress. */
export interface LogCopy {
	/**
	 * The record id of the job's own page: the "Job ID" in the runner's trace.
	 * The copy starts once it is known; a second id is ignored.
	 */
	setJobRecord(id: string): void;
	/**
	 * The job has ended: copies what is left, closes every page and the copy,
	 * and answers how it went. Call it once the container has stopped.
	 */
	finish(): Promise<LogCopyResult>;
}

export interface LogCopyResult {
	/** The job's bytes copied, without the line that says the copy stopped. */
	bytes: number;
	/** Pages beyond `maxPages`, not opened. */
	skippedPages: number;
	/** The copy stopped at `maxBytes`. */
	truncated: boolean;
	/** The pages folder was a link or no folder, so the copy stopped. */
	refused: boolean;
	/** Why the copy failed, if it did. */
	error?: string;
}

/** `<timeline id>_<record id>_<n>.log`, as the runner names its pages. */
const PAGE = /^[0-9a-f-]{36}_([0-9a-f-]{36})_(\d+)\.log$/;
const RECORD = /^[0-9a-f-]{36}$/;
const BOM = Buffer.from([0xef, 0xbb, 0xbf]);
/** Lines longer than this come in pieces. */
const MAX_LINE_BYTES = 64 * 1024;
const CHUNK_BYTES = 64 * 1024;
const NEWLINE = 0x0a;
/** Opens a page without following a link, and without waiting on a FIFO. */
const PAGE_FLAGS =
	constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK;

/** An open page of the job's log. */
interface Page {
	file: FileHandle;
	position: number;
}

/**
 * Copies the job's own page of the runner's log, from `<diag>/pages/`, into
 * `logFile` while the job runs. The runner deletes each page about half a
 * second after it is complete, so the copy opens each page as soon as it
 * appears; an open file can still be read after it is deleted. Everything in
 * the folder is the job's to write, so it follows the rules in "Security" in
 * docs/overview.md: only files named like pages, `pages` a real folder, no
 * links or FIFOs, at most `maxPages` pages, lines split at 64 KB, and the
 * copy capped at `maxBytes`.
 */
export function copyJobLog(
	diagFolder: string,
	logFile: string,
	options: LogCopyOptions,
): LogCopy {
	return new PageCopy(join(diagFolder, "pages"), logFile, options);
}

class PageCopy implements LogCopy {
	readonly #pages: string;
	readonly #logFile: string;
	readonly #maxBytes: number;
	readonly #maxPages: number;
	readonly #maxEntries: number;
	readonly #intervalMs: number;
	#record: string | undefined;
	#out: FileHandle | undefined;
	/** The pages opened and not yet read to their end, oldest first. */
	readonly #open: Page[] = [];
	/** The pages handled already, by file name. */
	readonly #known = new Set<string>();
	#opened = 0;
	#lineBytes = 0;
	#stopped = false;
	#finished = false;
	readonly #result: LogCopyResult = {
		bytes: 0,
		skippedPages: 0,
		truncated: false,
		refused: false,
	};
	/** The look in flight, which the next one and `finish` wait for. */
	#work: Promise<void> = Promise.resolve();
	#timer: ReturnType<typeof setTimeout> | undefined;

	constructor(pages: string, logFile: string, options: LogCopyOptions) {
		this.#pages = pages;
		this.#logFile = logFile;
		this.#maxBytes = options.maxBytes;
		this.#maxPages = options.maxPages ?? 500;
		this.#maxEntries = options.maxEntries ?? 10_000;
		this.#intervalMs = options.intervalMs ?? 200;
		this.#schedule();
	}

	setJobRecord(id: string): void {
		if (this.#record === undefined && RECORD.test(id)) this.#record = id;
	}

	async finish(): Promise<LogCopyResult> {
		this.#finished = true;
		clearTimeout(this.#timer);
		this.#work = this.#work.then(() => this.#look(true));
		await this.#work;
		await this.#closeAll();
		return { ...this.#result };
	}

	#schedule(): void {
		this.#timer = setTimeout(() => {
			this.#work = this.#work.then(() => this.#look(false));
			void this.#work.then(() => {
				if (!this.#finished) this.#schedule();
			});
		}, this.#intervalMs);
	}

	/** Opens the new pages and copies what was added. Never throws. */
	async #look(final: boolean): Promise<void> {
		try {
			this.#out ??= await open(this.#logFile, "w", 0o600);
			if (this.#stopped || this.#record === undefined) return;
			await this.#openNewPages(this.#record);
			await this.#copyPages(final);
		} catch (error) {
			this.#result.error =
				error instanceof Error ? error.message : String(error);
			this.#stopped = true;
		}
	}

	/** Opens the job's pages that appeared since the last look, in order. */
	async #openNewPages(record: string): Promise<void> {
		if (!(await this.#pagesFolderIsSafe())) return;
		for (const name of await this.#newPageNames(record)) {
			this.#known.add(name);
			if (this.#opened >= this.#maxPages) {
				this.#result.skippedPages += 1;
				continue;
			}
			const file = await this.#openPage(name);
			// Checked again after the open: the job may have swapped `pages`
			// for a link in between (Node has no `openat`).
			if (!(await this.#pagesFolderIsSafe())) {
				await file?.close();
				return;
			}
			if (file) {
				this.#opened += 1;
				this.#open.push({ file, position: 0 });
			}
		}
	}

	/**
	 * Whether `pages` is a real folder, or not there yet. Once it is a link
	 * or no folder, the copy stops for good: the job could point it at any
	 * folder of the Mac.
	 */
	async #pagesFolderIsSafe(): Promise<boolean> {
		const stats = await lstat(this.#pages).catch(
			(error: NodeJS.ErrnoException) => {
				if (error.code === "ENOENT") return undefined;
				throw error;
			},
		);
		if (stats === undefined) return false;
		if (stats.isDirectory() && !stats.isSymbolicLink()) return true;
		this.#result.refused = true;
		this.#stopped = true;
		return false;
	}

	/** The job's pages not seen before, by their number. */
	async #newPageNames(record: string): Promise<string[]> {
		const found: Array<{ name: string; number: number }> = [];
		let entries = 0;
		for await (const entry of await opendir(this.#pages)) {
			entries += 1;
			if (entries > this.#maxEntries) break;
			const match = PAGE.exec(entry.name);
			if (match?.[1] !== record || this.#known.has(entry.name)) continue;
			found.push({ name: entry.name, number: Number(match[2]) });
		}
		return found
			.toSorted((a, b) => a.number - b.number)
			.map(({ name }) => name);
	}

	/** Opens a page if it is a regular file; undefined for anything else. */
	async #openPage(name: string): Promise<FileHandle | undefined> {
		// A link (ELOOP) or a page deleted since the listing is skipped.
		const file = await open(join(this.#pages, name), PAGE_FLAGS).catch(
			() => undefined,
		);
		if (file && !(await file.stat()).isFile()) {
			await file.close();
			return undefined;
		}
		return file;
	}

	/**
	 * Copies what was added to the open pages. A page is complete once the
	 * next one exists, or when the job has ended; then it is closed.
	 */
	async #copyPages(final: boolean): Promise<void> {
		for (let page = this.#open[0]; page; page = this.#open[0]) {
			const complete = final || this.#open.length > 1;
			await this.#copyPage(page, complete);
			if (!complete || this.#stopped) return;
			await page.file.close();
			this.#open.shift();
		}
	}

	async #copyPage(page: Page, complete: boolean): Promise<void> {
		const buffer = Buffer.alloc(CHUNK_BYTES);
		while (!this.#stopped) {
			const { bytesRead } = await page.file.read(
				buffer,
				0,
				CHUNK_BYTES,
				page.position,
			);
			if (bytesRead === 0) return;
			let chunk = buffer.subarray(0, bytesRead);
			if (page.position === 0) {
				// Wait for the whole byte order mark, unless nothing else comes.
				if (bytesRead < BOM.length && !complete) return;
				if (chunk.subarray(0, BOM.length).equals(BOM)) {
					chunk = chunk.subarray(BOM.length);
				}
			}
			page.position += bytesRead;
			await this.#write(chunk);
		}
	}

	/** Writes the job's bytes, with long lines split, up to `maxBytes`. */
	async #write(chunk: Buffer): Promise<void> {
		const room = this.#maxBytes - this.#result.bytes;
		const kept = chunk.subarray(0, room);
		const out = this.#out as FileHandle;
		await out.write(this.#splitLongLines(kept));
		this.#result.bytes += kept.length;
		if (kept.length < chunk.length) {
			const megabytes = Math.round((this.#maxBytes / 1024 / 1024) * 10) / 10;
			await out.write(
				`\n[Backyard stopped copying this log at its limit of ${megabytes} MB]\n`,
			);
			this.#result.truncated = true;
			this.#stopped = true;
		}
	}

	/** `chunk` with a line break after every 64 KB of a single line. */
	#splitLongLines(chunk: Buffer): Buffer {
		const parts: Buffer[] = [];
		let start = 0;
		while (start < chunk.length) {
			const newline = chunk.indexOf(NEWLINE, start);
			const lineEnd = newline === -1 ? chunk.length : newline;
			const room = MAX_LINE_BYTES - this.#lineBytes;
			if (lineEnd - start <= room) {
				const end = newline === -1 ? chunk.length : newline + 1;
				parts.push(chunk.subarray(start, end));
				this.#lineBytes = newline === -1 ? this.#lineBytes + end - start : 0;
				start = end;
				continue;
			}
			const cut = characterStart(chunk, start + room, start);
			parts.push(chunk.subarray(start, cut), Buffer.from("\n"));
			this.#lineBytes = 0;
			start = cut;
		}
		return Buffer.concat(parts);
	}

	async #closeAll(): Promise<void> {
		for (const page of this.#open.splice(0)) {
			await page.file.close().catch(() => undefined);
		}
		await this.#out?.close().catch(() => undefined);
	}
}

/**
 * The start of the UTF-8 character at `index`, at most three bytes back and
 * never before `floor`, so a split does not cut a character in two.
 */
function characterStart(chunk: Buffer, index: number, floor: number): number {
	let start = index;
	const isContinuation = (byte: number | undefined) =>
		byte !== undefined && (byte & 0b1100_0000) === 0b1000_0000;
	while (start > floor && index - start < 3 && isContinuation(chunk[start])) {
		start -= 1;
	}
	return start;
}
