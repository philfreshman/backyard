import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, test } from "vite-plus/test";
import { type NewHistoryEntry, openHistory, SqliteHistory } from "./history.ts";

/** A job that passed on the Mac. */
const passed: NewHistoryEntry = {
	repo: "me/app",
	workflow: "Test",
	job: "unit",
	branch: "main",
	jobId: 101,
	runUrl: "https://github.com/me/app/actions/runs/1",
	place: "mac",
	result: "passed",
	finishedAt: new Date("2026-12-08T10:00:00Z"),
	waitedMs: 14_000,
	durationMs: 35_000,
	logPath: "/data/logs/backyard-job-1.log",
};

/** The `jobs` table as version 1 of the history made it. */
const VERSION_1_TABLE = `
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
	CREATE INDEX jobs_newest_first ON jobs (finished_at DESC, id DESC);
`;

/** `passed`, finished `minutes` after it, with the changes in `entry`. */
function later(
	minutes: number,
	entry: Partial<NewHistoryEntry> = {},
): NewHistoryEntry {
	const finishedAt = new Date(passed.finishedAt.getTime() + minutes * 60_000);
	return { ...passed, finishedAt, ...entry };
}

describe("SqliteHistory", () => {
	test("lists an added job with its id", () => {
		const history = new SqliteHistory(":memory:");

		const added = history.add(passed);

		expect(history.list()).toEqual({ entries: [added], total: 1 });
		expect(added).toEqual({ id: 1, ...passed });
	});

	test("pages through the jobs, newest first, and counts them all", () => {
		const history = new SqliteHistory(":memory:");
		const [first, second, third] = [later(1), later(3), later(2)].map((entry) =>
			history.add(entry),
		);

		expect(history.list({ limit: 2 })).toEqual({
			entries: [second, third],
			total: 3,
		});
		expect(history.list({ limit: 2, offset: 2 })).toEqual({
			entries: [first],
			total: 3,
		});
	});

	test("pages after a job shown, so a job that finishes in between shifts nothing", () => {
		const history = new SqliteHistory(":memory:");
		const [first, second, third] = [later(1), later(2), later(3)].map((entry) =>
			history.add(entry),
		);
		const firstPage = history.list({ limit: 2 });
		history.add(later(4));

		expect(firstPage.entries).toEqual([third, second]);
		expect(history.list({ limit: 2, after: second })).toEqual({
			entries: [first],
			total: 4,
		});
	});

	test("pages after a job by its id among jobs that finished at the same time", () => {
		const history = new SqliteHistory(":memory:");
		const [first, second, third] = [passed, passed, passed].map((entry) =>
			history.add(entry),
		);

		expect(history.list({ limit: 1, after: third }).entries).toEqual([second]);
		expect(history.list({ after: second }).entries).toEqual([first]);
	});

	test("skips the offset newest of the jobs after the one given", () => {
		const history = new SqliteHistory(":memory:");
		const [first, second, , fourth] = [1, 2, 3, 4].map((minutes) =>
			history.add(later(minutes)),
		);

		expect(history.list({ after: fourth, offset: 1 }).entries).toEqual([
			second,
			first,
		]);
	});

	test("filters by repo, result and place, alone or together", () => {
		const history = new SqliteHistory(":memory:");
		const [appPassed, appFailed, siteOnGitHub, siteFailed] = [
			later(1),
			later(2, { result: "failed" }),
			later(3, {
				repo: "me/site",
				place: "github",
				githubReason: "mac-full",
				waitedMs: 0,
			}),
			later(4, { repo: "me/site", result: "failed" }),
		].map((entry) => history.add(entry));

		expect(history.list({ repo: "me/app" }).entries).toEqual([
			appFailed,
			appPassed,
		]);
		expect(history.list({ result: "failed" }).entries).toEqual([
			siteFailed,
			appFailed,
		]);
		expect(history.list({ place: "github" })).toEqual({
			entries: [siteOnGitHub],
			total: 1,
		});
		expect(
			history.list({ repo: "me/site", result: "failed", place: "mac" }),
		).toEqual({ entries: [siteFailed], total: 1 });
	});

	test("matches a repo's name in any case, as GitHub does", () => {
		const history = new SqliteHistory(":memory:");
		const added = history.add(passed);

		expect(history.list({ repo: "Me/App" })).toEqual({
			entries: [added],
			total: 1,
		});
	});

	test("finds the job whose log is a container's, and none whose log only looks like it", () => {
		const history = new SqliteHistory(":memory:");
		const ofContainer = history.add(
			later(1, { logPath: "/data/logs/backyard-me-app-1.log" }),
		);
		for (const [minutes, name] of [
			[2, "backyard-me-app-10"],
			[3, "old-backyard-me-app-1"],
		] as const) {
			history.add(later(minutes, { logPath: `/data/logs/${name}.log` }));
		}
		history.add(later(4, { logPath: undefined }));

		expect(history.list({ container: "backyard-me-app-1" })).toEqual({
			entries: [ofContainer],
			total: 1,
		});
	});
});

describe("SqliteHistory.forgetLogs", () => {
	test("keeps how many log pages a job's copy ignored", () => {
		const history = new SqliteHistory(":memory:");

		const added = history.add({ ...passed, skippedLogPages: 12 });

		expect(history.list().entries).toEqual([added]);
		expect(added.skippedLogPages).toBe(12);
	});

	test("forgets the paths of deleted logs and keeps the jobs", () => {
		const history = new SqliteHistory(":memory:");
		const deleted = history.add(later(1, { logPath: "/data/logs/old.log" }));
		const kept = history.add(later(2, { logPath: "/data/logs/new.log" }));

		history.forgetLogs(["/data/logs/old.log"]);

		const { logPath: _deleted, ...withoutLog } = deleted;
		expect(history.list().entries).toEqual([kept, withoutLog]);
	});
});

describe("openHistory", () => {
	test("keeps the jobs in history.sqlite in the data folder, which it makes", async () => {
		const folder = await mkdtemp(join(tmpdir(), "backyard-history-"));
		try {
			const data = join(folder, "backyard");
			const history = openHistory(data);
			const added = history.add(passed);
			history.close();

			const reopened = openHistory(data);
			expect(reopened.list().entries).toEqual([added]);
			reopened.close();
		} finally {
			await rm(folder, { recursive: true, force: true });
		}
	});
});

describe("SqliteHistory, the table's version", () => {
	let folder: string;

	beforeEach(async () => {
		folder = await mkdtemp(join(tmpdir(), "backyard-history-"));
	});

	afterEach(async () => {
		await rm(folder, { recursive: true, force: true });
	});

	/** The `user_version` of the database at `path`. */
	function versionOf(path: string): number {
		const database = new DatabaseSync(path);
		const { user_version } = database.prepare("PRAGMA user_version").get() as {
			user_version: number;
		};
		database.close();
		return user_version;
	}

	test("marks a new database with the table's version, 3", () => {
		const path = join(folder, "history.sqlite");

		new SqliteHistory(path).close();

		expect(versionOf(path)).toBe(3);
	});

	test("moves a version 1 history to version 3 and keeps its jobs", () => {
		const path = join(folder, "history.sqlite");
		const old = new DatabaseSync(path);
		old.exec(`${VERSION_1_TABLE} PRAGMA user_version = 1;`);
		old.exec(`INSERT INTO jobs (repo, workflow, job, branch, job_id, run_url,
			place, result, finished_at, waited_ms, duration_ms, log_path)
			VALUES ('me/app', 'Test', 'unit', 'main', 101,
			'https://github.com/me/app/actions/runs/1', 'mac', 'passed',
			${passed.finishedAt.getTime()}, 14000, 35000,
			'/data/logs/backyard-job-1.log')`);
		old.close();

		const history = new SqliteHistory(path);
		expect(history.list().entries).toEqual([{ id: 1, ...passed }]);
		history.close();
		expect(versionOf(path)).toBe(3);
	});

	test("moves a version 2 history to version 3, keeps its jobs and takes jobs sent to GitHub while the Mac was offline", () => {
		const path = join(folder, "history.sqlite");
		const old = new DatabaseSync(path);
		old.exec(`${VERSION_1_TABLE}
			ALTER TABLE jobs ADD COLUMN skipped_log_pages INTEGER NOT NULL DEFAULT 0;
			PRAGMA user_version = 2;`);
		old.exec(`INSERT INTO jobs (repo, workflow, job, branch, job_id, run_url,
			place, github_reason, result, finished_at, waited_ms, duration_ms,
			log_path, skipped_log_pages)
			VALUES ('me/app', 'Test', 'unit', 'main', 101,
			'https://github.com/me/app/actions/runs/1', 'mac', NULL, 'passed',
			${passed.finishedAt.getTime()}, 14000, 35000,
			'/data/logs/backyard-job-1.log', 3)`);
		old.close();
		const offline = later(1, {
			jobId: 102,
			place: "github",
			githubReason: "mac-offline",
			logPath: undefined,
		});

		const history = new SqliteHistory(path);
		history.add(offline);

		expect(history.list().entries).toEqual([
			{ id: 2, ...offline },
			{ id: 1, ...passed, skippedLogPages: 3 },
		]);
		history.close();
		expect(versionOf(path)).toBe(3);
	});

	test("refuses a history from a newer Backyard, and leaves it as it is", () => {
		const path = join(folder, "history.sqlite");
		const newer = new DatabaseSync(path);
		newer.exec("PRAGMA user_version = 4");
		newer.close();

		expect(() => new SqliteHistory(path)).toThrow(/newer Backyard/);
		expect(versionOf(path)).toBe(4);
	});
});
