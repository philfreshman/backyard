import { describe, expect, test } from "vite-plus/test";
import type { CapacitySettings } from "./capacity.ts";
import { jobsToStart, queueOrder, type WaitingJob } from "./queue.ts";

function job(id: number, repo: string, queuedAt: string): WaitingJob {
	return { id, repo, queuedAt: new Date(queuedAt) };
}

const ids = (jobs: readonly WaitingJob[]) => jobs.map((each) => each.id);

const noPausedRepos: ReadonlySet<string> = new Set();

describe("queueOrder", () => {
	test("puts the oldest job first, across all repos", () => {
		const jobs = [
			job(3, "me/b", "2026-12-08T10:00:03Z"),
			job(1, "me/a", "2026-12-08T10:00:01Z"),
			job(2, "me/b", "2026-12-08T10:00:02Z"),
		];
		expect(ids(queueOrder(jobs, noPausedRepos))).toEqual([1, 2, 3]);
	});

	test("does not group the jobs of one repo together", () => {
		const jobs = [
			job(10, "me/a", "2026-12-08T10:00:01Z"),
			job(11, "me/a", "2026-12-08T10:00:03Z"),
			job(20, "me/b", "2026-12-08T10:00:02Z"),
		];
		expect(ids(queueOrder(jobs, noPausedRepos))).toEqual([10, 20, 11]);
	});

	test("breaks a tie in time by the lower job id, whatever the input order", () => {
		const same = "2026-12-08T10:00:00Z";
		const jobs = [
			job(7, "me/a", same),
			job(5, "me/b", same),
			job(6, "me/a", same),
		];
		expect(ids(queueOrder(jobs, noPausedRepos))).toEqual([5, 6, 7]);
		expect(ids(queueOrder(jobs.toReversed(), noPausedRepos))).toEqual([
			5, 6, 7,
		]);
	});

	test("skips the jobs of paused repos", () => {
		const jobs = [
			job(1, "me/paused", "2026-12-08T10:00:01Z"),
			job(2, "me/a", "2026-12-08T10:00:02Z"),
			job(3, "me/paused", "2026-12-08T10:00:03Z"),
		];
		expect(ids(queueOrder(jobs, new Set(["me/paused"])))).toEqual([2]);
	});

	test("is empty when every repo is paused", () => {
		const jobs = [job(1, "me/a", "2026-12-08T10:00:01Z")];
		expect(queueOrder(jobs, new Set(["me/a"]))).toEqual([]);
	});

	test("leaves the given list as it was", () => {
		const jobs = [
			job(2, "me/a", "2026-12-08T10:00:02Z"),
			job(1, "me/a", "2026-12-08T10:00:01Z"),
		];
		queueOrder(jobs, noPausedRepos);
		expect(ids(jobs)).toEqual([2, 1]);
	});

	test("keeps any extra fields of the jobs", () => {
		const jobs = [{ ...job(1, "me/a", "2026-12-08T10:00:01Z"), runId: 42 }];
		expect(queueOrder(jobs, noPausedRepos)[0]?.runId).toBe(42);
	});
});

describe("jobsToStart", () => {
	const settings: CapacitySettings = {
		maxParallelJobs: 3,
		whenFull: "queue",
		maxTotalJobs: 6,
	};

	const waiting = [
		job(4, "me/a", "2026-12-08T10:00:04Z"),
		job(1, "me/b", "2026-12-08T10:00:01Z"),
		job(3, "me/a", "2026-12-08T10:00:03Z"),
		job(2, "me/paused", "2026-12-08T10:00:02Z"),
	];

	const paused = new Set(["me/paused"]);

	test("starts the oldest jobs while slots are free", () => {
		expect(ids(jobsToStart(waiting, 1, paused, settings))).toEqual([1, 3]);
	});

	test("starts every job of a repo that is not paused when there is room", () => {
		expect(ids(jobsToStart(waiting, 0, paused, settings))).toEqual([1, 3, 4]);
	});

	test("starts nothing when every slot is busy", () => {
		expect(jobsToStart(waiting, 3, paused, settings)).toEqual([]);
	});

	test("starts nothing above the limit, for example after the limit was lowered", () => {
		expect(jobsToStart(waiting, 5, paused, settings)).toEqual([]);
	});
});
