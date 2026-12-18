import { mkdirSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import type * as z from "zod";
import type {
	githubReasonSchema,
	historyEntrySchema,
	jobPlaceSchema,
	jobResultSchema,
} from "../../rules/messages.ts";
import type { RepoName } from "../github/github.ts";

/** Where a job ran. */
export type JobPlace = z.infer<typeof jobPlaceSchema>;

export type GitHubReason = z.infer<typeof githubReasonSchema>;

export type JobResult = z.infer<typeof jobResultSchema>;

/** A finished job, as the history holds it in memory: its date a `Date`. */
export type HistoryEntry = z.output<typeof historyEntrySchema>;

export type NewHistoryEntry = Omit<HistoryEntry, "id">;

/** Which jobs to list, and which page of them. A filter not given matches every job. */
export interface HistoryQuery {
	repo?: RepoName;
	result?: JobResult;
	place?: JobPlace;
	/** The job container whose log is the job's: `<container>.log`. */
	container?: string;
	/** At most this many jobs; 50 when not given. */
	limit?: number;
	/** Skips this many of the newest jobs, of those after `after` when given. */
	offset?: number;
	/**
	 * Starts after this job, the last one of the page before: a job that
	 * finished since that page was asked for cannot shift the next one, as
	 * it does with `offset`.
	 */
	after?: Pick<HistoryEntry, "finishedAt" | "id">;
}

/** A page of the history, newest job first. */
export interface HistoryPage {
	entries: HistoryEntry[];
	/** How many jobs match the query, on every page. */
	total: number;
}

/**
 * The finished jobs, for the History screen. The app gets one passed in;
 * `SqliteHistory` is the real one, and tests use it with an in-memory
 * database (`:memory:`).
 */
export interface History {
	add(entry: NewHistoryEntry): HistoryEntry;
	list(query?: HistoryQuery): HistoryPage;
	/** Every repo the history holds jobs of, in alphabetical order. */
	repos(): RepoName[];
	/** Forgets the log paths of the jobs whose log file was deleted. */
	forgetLogs(paths: readonly string[]): void;
	/**
	 * Whether a job of `repo` with this workflow and job name ran on the Mac
	 * before. A repo's name matches in any case.
	 */
	ranOnMac(repo: RepoName, workflow: string, job: string): boolean;
	/**
	 * Whether a job of the run at `runUrl` was drained on quit. A re-run
	 * keeps its run's link.
	 */
	wasDrained(runUrl: string): boolean;
}

/** A row of the `jobs` table. */
interface JobRow {
	id: number;
	repo: string;
	workflow: string;
	job: string;
	branch: string;
	job_id: number;
	run_url: string;
	place: JobPlace;
	github_reason: GitHubReason | null;
	result: JobResult;
	finished_at: number;
	waited_ms: number;
	duration_ms: number;
	log_path: string | null;
	skipped_log_pages: number;
}

/** How many jobs a page holds when the query names no `limit`. */
const DEFAULT_PAGE_SIZE = 50;

/**
 * The rows that match the filters `:repo`, `:result`, `:place` and
 * `:logFile` (the end of a log path, `/<container>.log`); null matches all.
 * A repo's name matches in any case, as on GitHub.
 */
const MATCHES = `(:repo IS NULL OR repo = :repo COLLATE NOCASE)
	AND (:result IS NULL OR result = :result)
	AND (:place IS NULL OR place = :place)
	AND (:logFile IS NULL OR substr(log_path, -length(:logFile)) = :logFile)`;

/** The `jobs` table and its index, as version 1 made them. */
const VERSION_1 = `
	CREATE TABLE jobs (
		id INTEGER PRIMARY KEY,
		repo TEXT NOT NULL,
		workflow TEXT NOT NULL,
		job TEXT NOT NULL,
		branch TEXT NOT NULL,
		job_id INTEGER NOT NULL,
		run_url TEXT NOT NULL,
		place TEXT NOT NULL CHECK (place IN ('mac', 'github')),
		github_reason TEXT
			CHECK (github_reason IN ('mac-full', 'fork-pr', 'drained')),
		result TEXT NOT NULL
			CHECK (result IN ('passed', 'failed', 'cancelled')),
		finished_at INTEGER NOT NULL,
		waited_ms INTEGER NOT NULL,
		duration_ms INTEGER NOT NULL,
		log_path TEXT
	);
	-- The History screen lists the newest jobs first.
	CREATE INDEX jobs_newest_first ON jobs (finished_at DESC, id DESC);
`;

/**
 * Each version's change to the table, from an empty database on: entry `n`
 * turns version `n` into version `n + 1`. A change to the table adds one at
 * the end and leaves the ones before as they are.
 */
const MIGRATIONS = [
	VERSION_1,
	// Version 2: how many pages of a job's log the copy ignored (#26).
	"ALTER TABLE jobs ADD COLUMN skipped_log_pages INTEGER NOT NULL DEFAULT 0;",
	// Version 3: the reason `mac-offline` (#100). SQLite cannot change a
	// CHECK, so the table is made again with the jobs copied over.
	`
	CREATE TABLE jobs_3 (
		id INTEGER PRIMARY KEY,
		repo TEXT NOT NULL,
		workflow TEXT NOT NULL,
		job TEXT NOT NULL,
		branch TEXT NOT NULL,
		job_id INTEGER NOT NULL,
		run_url TEXT NOT NULL,
		place TEXT NOT NULL CHECK (place IN ('mac', 'github')),
		github_reason TEXT CHECK (
			github_reason IN ('mac-full', 'mac-offline', 'fork-pr', 'drained')
		),
		result TEXT NOT NULL
			CHECK (result IN ('passed', 'failed', 'cancelled')),
		finished_at INTEGER NOT NULL,
		waited_ms INTEGER NOT NULL,
		duration_ms INTEGER NOT NULL,
		log_path TEXT,
		skipped_log_pages INTEGER NOT NULL DEFAULT 0
	);
	INSERT INTO jobs_3 (id, repo, workflow, job, branch, job_id, run_url,
		place, github_reason, result, finished_at, waited_ms, duration_ms,
		log_path, skipped_log_pages)
	SELECT id, repo, workflow, job, branch, job_id, run_url, place,
		github_reason, result, finished_at, waited_ms, duration_ms, log_path,
		skipped_log_pages
	FROM jobs;
	DROP TABLE jobs;
	ALTER TABLE jobs_3 RENAME TO jobs;
	CREATE INDEX jobs_newest_first ON jobs (finished_at DESC, id DESC);
	`,
];

/**
 * The version of the `jobs` table this code reads and writes, kept in
 * SQLite's `user_version`.
 */
const TABLE_VERSION = MIGRATIONS.length;

/** The history in a SQLite database file, through Node's `node:sqlite`. */
export class SqliteHistory implements History {
	readonly #database: DatabaseSync;

	/**
	 * Opens the database at `path`, and makes its table if it is new. Throws
	 * at a database a newer Backyard wrote, and leaves it as it is.
	 */
	constructor(path: string) {
		this.#database = new DatabaseSync(path);
		try {
			this.#makeTable(path);
		} catch (error) {
			this.#database.close();
			throw error;
		}
	}

	/**
	 * Makes the table in a new database, or brings an older one up to date,
	 * after checking its version.
	 */
	#makeTable(path: string): void {
		const { user_version: version } = this.#database
			.prepare("PRAGMA user_version")
			.get() as { user_version: number };
		if (version > TABLE_VERSION) {
			throw new Error(
				`${path} is from a newer Backyard: its table is version ${version}, this one reads up to ${TABLE_VERSION}`,
			);
		}
		if (version < TABLE_VERSION) {
			const changes = MIGRATIONS.slice(version).join("\n");
			this.#database.exec(
				`BEGIN; ${changes} PRAGMA user_version = ${TABLE_VERSION}; COMMIT;`,
			);
		}
	}

	add(entry: NewHistoryEntry): HistoryEntry {
		const { lastInsertRowid } = this.#database
			.prepare(
				`INSERT INTO jobs (repo, workflow, job, branch, job_id, run_url,
					place, github_reason, result, finished_at, waited_ms,
					duration_ms, log_path, skipped_log_pages)
				VALUES (:repo, :workflow, :job, :branch, :jobId, :runUrl, :place,
					:githubReason, :result, :finishedAt, :waitedMs, :durationMs,
					:logPath, :skippedLogPages)`,
			)
			.run({
				repo: entry.repo,
				workflow: entry.workflow,
				job: entry.job,
				branch: entry.branch,
				jobId: entry.jobId,
				runUrl: entry.runUrl,
				place: entry.place,
				githubReason: entry.githubReason ?? null,
				result: entry.result,
				finishedAt: entry.finishedAt.getTime(),
				waitedMs: entry.waitedMs,
				durationMs: entry.durationMs,
				logPath: entry.logPath ?? null,
				skippedLogPages: entry.skippedLogPages ?? 0,
			});
		return { id: Number(lastInsertRowid), ...entry };
	}

	list(query: HistoryQuery = {}): HistoryPage {
		const filters = filtersOf(query);
		const rows = this.#database
			.prepare(
				`SELECT * FROM jobs WHERE ${MATCHES}
				AND (:afterAt IS NULL OR (finished_at, id) < (:afterAt, :afterId))
				ORDER BY finished_at DESC, id DESC
				LIMIT :limit OFFSET :offset`,
			)
			.all({ ...filters, ...pageOf(query) }) as unknown as JobRow[];
		const { total } = this.#database
			.prepare(`SELECT count(*) AS total FROM jobs WHERE ${MATCHES}`)
			.get(filters) as { total: number };
		return { entries: rows.map(toEntry), total };
	}

	repos(): RepoName[] {
		const rows = this.#database
			.prepare("SELECT DISTINCT repo FROM jobs ORDER BY repo")
			.all() as unknown as Array<{ repo: string }>;
		return rows.map(({ repo }) => repo);
	}

	forgetLogs(paths: readonly string[]): void {
		const forget = this.#database.prepare(
			"UPDATE jobs SET log_path = NULL WHERE log_path = ?",
		);
		for (const path of paths) forget.run(path);
	}

	ranOnMac(repo: RepoName, workflow: string, job: string): boolean {
		return this.#holds(
			`repo = :repo COLLATE NOCASE AND workflow = :workflow AND job = :job
			AND place = 'mac'`,
			{ repo, workflow, job },
		);
	}

	wasDrained(runUrl: string): boolean {
		return this.#holds("run_url = :runUrl AND github_reason = 'drained'", {
			runUrl,
		});
	}

	/** Whether a job matches `where`, with its named parameters. */
	#holds(where: string, parameters: Record<string, string>): boolean {
		const row = this.#database
			.prepare(`SELECT 1 FROM jobs WHERE ${where} LIMIT 1`)
			.get(parameters);
		return row !== undefined;
	}

	/** Closes the database file. */
	close(): void {
		this.#database.close();
	}
}

/**
 * The history in `history.sqlite` in the data folder. Makes the folder when
 * it does not exist yet.
 */
export function openHistory(dataFolder: string): SqliteHistory {
	mkdirSync(dataFolder, { recursive: true });
	return new SqliteHistory(`${dataFolder}/history.sqlite`);
}

/** The parameters of `MATCHES` for `query`'s filters; null matches every job. */
function filtersOf(query: HistoryQuery) {
	return {
		repo: query.repo ?? null,
		result: query.result ?? null,
		place: query.place ?? null,
		logFile: query.container ? `/${query.container}.log` : null,
	};
}

/** The parameters that pick `query`'s page of the jobs that match. */
function pageOf(query: HistoryQuery) {
	return {
		limit: query.limit ?? DEFAULT_PAGE_SIZE,
		offset: query.offset ?? 0,
		afterAt: query.after?.finishedAt.getTime() ?? null,
		afterId: query.after?.id ?? null,
	};
}

function toEntry(row: JobRow): HistoryEntry {
	return {
		id: row.id,
		repo: row.repo,
		workflow: row.workflow,
		job: row.job,
		branch: row.branch,
		jobId: row.job_id,
		runUrl: row.run_url,
		place: row.place,
		...(row.github_reason ? { githubReason: row.github_reason } : {}),
		result: row.result,
		finishedAt: new Date(row.finished_at),
		waitedMs: row.waited_ms,
		durationMs: row.duration_ms,
		...(row.log_path ? { logPath: row.log_path } : {}),
		...(row.skipped_log_pages > 0
			? { skippedLogPages: row.skipped_log_pages }
			: {}),
	};
}
