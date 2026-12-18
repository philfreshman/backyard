import { describe, expect, test } from "vite-plus/test";
import { FakeClock } from "../adapters/clock/fake.ts";
import { FakeGitHub } from "../adapters/github/fake.ts";
import { type BackyardJob, GitHubError } from "../adapters/github/github.ts";
import type { NewHistoryEntry } from "../adapters/storage/history.ts";
import { MacJobs, type MacRunner } from "./mac-jobs.ts";

const REPO = "me/app";
/** How long the app waits before it asks GitHub about a job again. */
const RETRY_MS = 2_000;
const HOUR_MS = 60 * 60 * 1000;

/** A job of a push to `me/app`. */
function job(id: number, change: Partial<BackyardJob> = {}): BackyardJob {
	return {
		id,
		repo: REPO,
		queuedAt: new Date("2026-12-01T09:59:00Z"),
		name: `test ${id}`,
		runId: 100 + id,
		workflowName: "CI",
		headBranch: "main",
		event: "push",
		headRepository: REPO,
		runUrl: `https://github.com/${REPO}/actions/runs/${100 + id}`,
		...change,
	};
}

/** A runner of `me/app` started at `startedAt`, without a job yet. */
function runner(name: string, startedAt: Date): MacRunner {
	return {
		name,
		repo: REPO,
		startedAt,
		jobId: undefined,
		stopRequested: false,
	};
}

/**
 * GitHub that shows a job completed only from the `completesOnAsk`-th time
 * it is asked about one, as right after a container ended.
 */
class SlowGitHub extends FakeGitHub {
	completesOnAsk = Number.POSITIVE_INFINITY;
	#asked = 0;

	override async getJob(repo: string, jobId: number) {
		this.#asked += 1;
		if (this.#asked === this.completesOnAsk) this.finishJob(jobId, "success");
		return super.getJob(repo, jobId);
	}
}

/**
 * Answers `promise`, moving the clock on past each wait between two asks to
 * GitHub, for at most two seconds of real time.
 */
async function settle<T>(promise: Promise<T>, clock: FakeClock): Promise<T> {
	let settled = false;
	const done = () => {
		settled = true;
	};
	promise.then(done, done);
	const deadline = Date.now() + 2_000;
	while (!settled) {
		if (Date.now() > deadline) throw new Error("Timed out");
		if (clock.sleeping > 0) clock.advance(RETRY_MS);
		else await new Promise((resolve) => setTimeout(resolve, 1));
	}
	return promise;
}

function setup() {
	const github = new SlowGitHub();
	const clock = new FakeClock();
	const runners: MacRunner[] = [];
	const recorded: NewHistoryEntry[] = [];
	const errors: string[] = [];
	const app = { stopping: false };
	const macJobs = new MacJobs({
		github,
		clock,
		runners: () => runners,
		stopping: () => app.stopping,
		record: (entry) => recorded.push(entry),
		reportError: (message) => errors.push(message),
	});
	return {
		github,
		clock,
		runners,
		recorded,
		errors,
		app,
		macJobs,
		/** The jobs GitHub was asked about, by id. */
		asked: () =>
			github.calls
				.filter(({ method }) => method === "getJob")
				.map(({ args }) => args[1]),
		/** One round of the job loop: a poll, then what it showed. */
		round: async () => {
			const poll = await github.poll(REPO);
			macJobs.noteSeen([poll], clock.now());
			macJobs.noteTaken([poll]);
		},
	};
}

describe("MacJobs", () => {
	test("records the job a poll showed with the runner once its container ends", async () => {
		const { github, clock, runners, recorded, macJobs, round } = setup();
		const mac = runner("backyard-a", clock.now());
		runners.push(mac);
		github.queueJob(job(1));
		await round();
		clock.advance(5_000);
		github.startJob(1, mac.name, clock.now());
		await round();
		clock.advance(60_000);
		github.finishJob(1, "success", clock.now());

		expect(await macJobs.recordEnded(mac, undefined)).toBe(true);

		expect(mac.jobId).toBe(1);
		expect(recorded).toEqual([
			{
				repo: REPO,
				workflow: "CI",
				job: "test 1",
				branch: "main",
				jobId: 1,
				runUrl: `https://github.com/${REPO}/actions/runs/101`,
				place: "mac",
				result: "passed",
				finishedAt: new Date("2026-12-01T10:01:05Z"),
				waitedMs: 5_000,
				durationMs: 60_000,
			},
		]);
	});

	test("tells the jobs of two runners of one repo apart when no poll showed either runner", async () => {
		const { github, clock, runners, recorded, macJobs, round } = setup();
		const [a, b] = [
			runner("backyard-a", clock.now()),
			runner("backyard-b", clock.now()),
		];
		runners.push(a, b);
		github.queueJob(job(1));
		github.queueJob(job(2));
		await round();
		github.startJob(1, a.name);
		github.startJob(2, b.name);
		github.finishJob(1, "success");
		github.finishJob(2, "failure");

		runners.splice(1, 1);
		expect(await macJobs.recordEnded(b, undefined)).toBe(true);
		runners.splice(0, 1);
		expect(await macJobs.recordEnded(a, undefined)).toBe(true);

		expect(recorded.map(({ jobId, result }) => [jobId, result])).toEqual([
			[2, "failed"],
			[1, "passed"],
		]);
	});

	test("asks GitHub only about jobs of the runner's repo seen since it started that no other runner took", async () => {
		const { github, clock, runners, macJobs, asked, round } = setup();
		github.queueJob(job(1));
		await round();
		github.startJob(1, "someone-else");
		github.finishJob(1, "success");
		clock.advance(1_000);
		const [a, b] = [
			runner("backyard-a", clock.now()),
			runner("backyard-b", clock.now()),
		];
		runners.push(a, b);
		github.queueJob(job(2));
		github.queueJob(job(3));
		github.queueJob(job(4, { repo: "me/other" }));
		await round();
		macJobs.noteSeen([await github.poll("me/other")], clock.now());
		github.startJob(2, a.name);
		await round();

		runners.splice(1, 1);
		expect(await settle(macJobs.recordEnded(b, undefined), clock)).toBe(false);

		expect(asked()).toEqual([3]);
	});

	test("asks GitHub about the ten jobs seen last, the latest first", async () => {
		const { github, clock, errors, macJobs, asked, round } = setup();
		const mac = runner("backyard-a", clock.now());
		for (const id of [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12]) {
			github.queueJob(job(id));
			await round();
			clock.advance(1_000);
			github.startJob(id, "someone-else");
			github.finishJob(id, "success");
		}

		expect(await settle(macJobs.recordEnded(mac, undefined), clock)).toBe(
			false,
		);

		expect(asked()).toEqual([12, 11, 10, 9, 8, 7, 6, 5, 4, 3]);
		expect(errors).toEqual([]);
	});

	test.each([
		{
			when: "it shows the job completed at once",
			completesOnAsk: 1,
			asks: 1,
			result: "passed",
		},
		{
			when: "it shows the job completed on the third ask",
			completesOnAsk: 3,
			asks: 3,
			result: "passed",
		},
		{
			when: "it never shows the job completed",
			asks: 5,
			result: "failed",
		},
		{
			when: "it never shows a job completed whose container the app stopped",
			stopped: true,
			asks: 5,
			result: "cancelled",
		},
		{
			when: "it answers on the fifth ask only",
			failures: 4,
			completesOnAsk: 5,
			asks: 5,
			result: "passed",
		},
		{
			when: "it never answers",
			failures: 5,
			asks: 5,
			result: undefined,
		},
		{
			when: "the app stops",
			stopping: true,
			asks: 1,
			result: "failed",
		},
	])(
		"after the container ended, asks GitHub $asks times, 2 s apart, when $when",
		async ({
			completesOnAsk,
			failures = 0,
			stopped = false,
			stopping = false,
			asks,
			result,
		}) => {
			const {
				github,
				clock,
				runners,
				recorded,
				errors,
				app,
				macJobs,
				asked,
				round,
			} = setup();
			const mac = {
				...runner("backyard-a", clock.now()),
				stopRequested: stopped,
			};
			runners.push(mac);
			github.queueJob(job(1));
			await round();
			github.startJob(1, mac.name, clock.now());
			await round();
			runners.splice(0, 1);
			github.completesOnAsk = completesOnAsk ?? Number.POSITIVE_INFINITY;
			for (let i = 0; i < failures; i++) {
				github.failNext("getJob", new GitHubError("Server error", 502));
			}
			app.stopping = stopping;
			const endedAt = clock.now().getTime();

			const wrote = await settle(macJobs.recordEnded(mac, undefined), clock);

			expect(wrote).toBe(result !== undefined);
			expect(asked()).toHaveLength(asks);
			expect(clock.now().getTime() - endedAt).toBe((asks - 1) * RETRY_MS);
			expect(recorded.map((entry) => entry.result)).toEqual(
				result === undefined ? [] : [result],
			);
			expect(errors).toEqual(
				result === undefined
					? [
							"The result of job 1 of me/app, which backyard-a ran, could not be read from GitHub; the job has no history row",
						]
					: [],
			);
		},
	);

	test("forgets a job no poll showed for an hour, unless a runner took it", async () => {
		const { github, clock, runners, macJobs, round } = setup();
		const mac = runner("backyard-a", clock.now());
		runners.push(mac);
		github.queueJob(job(1));
		github.queueJob(job(2));
		await round();
		github.startJob(1, mac.name);
		await round();
		github.finishJob(1, "success");
		github.startJob(2, "someone-else");
		github.finishJob(2, "success");

		clock.advance(HOUR_MS);
		await round();
		expect([macJobs.seen(1), macJobs.seen(2)]).toEqual([
			expect.anything(),
			expect.anything(),
		]);

		clock.advance(1);
		await round();
		expect([macJobs.seen(1), macJobs.seen(2)]).toEqual([
			expect.anything(),
			undefined,
		]);
	});
});
