import { describe, expect, test } from "vite-plus/test";
import { FakeGitHub } from "./fake.ts";
import { type BackyardJob, GitHubError } from "./github.ts";

function job(id: number, repo: string, runId: number): BackyardJob {
	return {
		id,
		repo,
		name: `job ${id}`,
		queuedAt: new Date("2026-12-08T10:00:00Z"),
		runId,
		workflowName: "CI",
		headBranch: "main",
		event: "push",
		headRepository: repo,
		runUrl: `https://github.com/${repo}/actions/runs/${runId}`,
	};
}

describe("FakeGitHub", () => {
	test("answers the jobs queued for a repo", async () => {
		const github = new FakeGitHub();
		github.queueJob(job(1, "me/a", 10));
		github.queueJob(job(2, "me/b", 20));

		expect(await github.poll("me/a")).toEqual({
			queued: [job(1, "me/a", 10)],
			running: [],
			others: [],
		});
		expect((await github.poll("me/c")).queued).toEqual([]);
	});

	test("a queued job's run is queued", async () => {
		const github = new FakeGitHub();
		github.queueJob(job(1, "me/a", 10));

		expect(await github.getRun("me/a", 10)).toMatchObject({
			status: "queued",
			conclusion: null,
		});
	});

	test("a runner takes one job and finishes it", async () => {
		const github = new FakeGitHub();
		github.queueJob(job(1, "me/a", 10));
		github.queueJob(job(2, "me/a", 10));

		github.startJob(1, "backyard-jit-1");
		expect(await github.poll("me/a")).toEqual({
			queued: [job(2, "me/a", 10)],
			running: [
				{ ...job(1, "me/a", 10), runnerName: "backyard-jit-1", steps: [] },
			],
			others: [],
		});
		expect(await github.getRun("me/a", 10)).toMatchObject({
			status: "in_progress",
			conclusion: null,
		});

		github.finishJob(1, "success");
		expect(await github.poll("me/a")).toEqual({
			queued: [job(2, "me/a", 10)],
			running: [],
			others: [],
		});
		expect(await github.getRun("me/a", 10)).toMatchObject({
			status: "in_progress",
		});
	});

	test("lists a job on a GitHub-hosted runner with the other jobs while its run has not completed", async () => {
		const github = new FakeGitHub();
		const started = new Date("2026-12-08T10:00:10Z");
		const finished = new Date("2026-12-08T10:01:10Z");
		github.queueJob(job(1, "me/a", 10));
		github.startHostedJob(job(2, "me/a", 10), started);

		github.finishJob(2, "success", finished);
		expect((await github.poll("me/a")).others).toEqual([
			{
				...job(2, "me/a", 10),
				status: "completed",
				conclusion: "success",
				startedAt: started,
				completedAt: finished,
			},
		]);
		expect(await github.getJob("me/a", 2)).toMatchObject({
			status: "completed",
			conclusion: "success",
		});

		github.startJob(1, "backyard-jit-1");
		github.finishJob(1, "success");
		expect((await github.poll("me/a")).others).toEqual([]);
		expect(await github.getRun("me/a", 10)).toMatchObject({
			status: "completed",
		});
	});

	test("a run ends with its last job", async () => {
		const github = new FakeGitHub();
		github.queueJob(job(1, "me/a", 10));
		github.startJob(1, "backyard-jit-1");
		github.finishJob(1, "failure");

		expect(await github.getRun("me/a", 10)).toEqual({
			id: 10,
			status: "completed",
			conclusion: "failure",
			url: "https://github.com/me/a/actions/runs/10",
		});
	});

	test("tells a job's status, its runner, its result and when it ran", async () => {
		const github = new FakeGitHub();
		github.queueJob(job(1, "me/a", 10));
		expect(await github.getJob("me/a", 1)).toEqual({
			id: 1,
			status: "queued",
			conclusion: null,
			runnerName: null,
			startedAt: null,
			completedAt: null,
		});

		const started = new Date("2026-12-08T10:00:10Z");
		const finished = new Date("2026-12-08T10:01:10Z");
		github.startJob(1, "backyard-jit-1", started);
		expect(await github.getJob("me/a", 1)).toMatchObject({
			status: "in_progress",
			runnerName: "backyard-jit-1",
			startedAt: started,
		});

		github.finishJob(1, "success", finished);
		expect(await github.getJob("me/a", 1)).toEqual({
			id: 1,
			status: "completed",
			conclusion: "success",
			runnerName: "backyard-jit-1",
			startedAt: started,
			completedAt: finished,
		});
		await expect(github.getJob("me/a", 2)).rejects.toMatchObject({
			status: 404,
		});
	});

	test("a cancelled run cancels its jobs", async () => {
		const github = new FakeGitHub();
		github.queueJob(job(1, "me/a", 10));
		await github.cancelRun("me/a", 10);
		expect(await github.getJob("me/a", 1)).toMatchObject({
			status: "completed",
			conclusion: "cancelled",
		});
	});

	test("deletes a one-time runner's registration once its job is done", async () => {
		const github = new FakeGitHub();
		github.queueJob(job(1, "me/a", 10));
		const { runnerId } = await github.createJitRunner("me/a", "backyard-jit-1");
		github.startJob(1, "backyard-jit-1");
		github.finishJob(1, "success");
		expect(github.runners.has(runnerId)).toBe(false);
	});

	test("refuses to start a job that is not queued, or finish one that is not running", () => {
		const github = new FakeGitHub();
		github.queueJob(job(1, "me/a", 10));
		expect(() => github.finishJob(1, "success")).toThrow("not running");
		github.startJob(1, "backyard-jit-1");
		expect(() => github.startJob(1, "backyard-jit-2")).toThrow("not queued");
	});

	test("keeps each one-time runner registered until it is deleted", async () => {
		const github = new FakeGitHub();
		const first = await github.createJitRunner("me/a", "backyard-jit-1");
		const second = await github.createJitRunner("me/a", "backyard-jit-2");
		expect(first.runnerId).not.toBe(second.runnerId);
		expect([...github.runners.values()]).toEqual([
			{ repo: "me/a", name: "backyard-jit-1" },
			{ repo: "me/a", name: "backyard-jit-2" },
		]);

		await github.deleteRunner("me/a", first.runnerId);
		expect([...github.runners.keys()]).toEqual([second.runnerId]);
		await expect(github.deleteRunner("me/a", first.runnerId)).rejects.toThrow(
			GitHubError,
		);
	});

	test("hands out gate tokens that have not expired", async () => {
		const github = new FakeGitHub();
		const registration = await github.createRegistrationToken("me/a");
		const removal = await github.createRemoveToken("me/a");
		expect(registration.token).not.toBe(removal.token);
		expect(registration.expiresAt.getTime()).toBeGreaterThan(Date.now());
	});

	test("cancelling a run ends its queued and running jobs", async () => {
		const github = new FakeGitHub();
		github.queueJob(job(1, "me/a", 10));
		github.queueJob(job(2, "me/a", 11));

		github.queueJob(job(3, "me/a", 10));
		github.startJob(3, "backyard-jit-1");
		await github.cancelRun("me/a", 10);
		expect(await github.poll("me/a")).toEqual({
			queued: [job(2, "me/a", 11)],
			running: [],
			others: [],
		});
		expect(await github.getRun("me/a", 10)).toEqual({
			id: 10,
			status: "completed",
			conclusion: "cancelled",
			url: "https://github.com/me/a/actions/runs/10",
		});
	});

	test("a re-run run is queued again", async () => {
		const github = new FakeGitHub();
		await github.cancelRun("me/a", 10);
		await github.rerunRun("me/a", 10);
		expect(await github.getRun("me/a", 10)).toMatchObject({
			status: "queued",
			conclusion: null,
		});
	});

	test("refuses to re-run a run that has not completed, as GitHub does", async () => {
		const github = new FakeGitHub();
		github.queueJob(job(1, "me/a", 10));
		github.startJob(1, "backyard-jit-1");

		await expect(github.rerunRun("me/a", 10)).rejects.toMatchObject({
			status: 403,
		});
		expect(await github.getRun("me/a", 10)).toMatchObject({
			status: "in_progress",
		});
	});

	test("reads runs a test sets, and refuses unknown ones", async () => {
		const github = new FakeGitHub();
		const run = {
			id: 7,
			status: "completed",
			conclusion: "success",
			url: "https://github.com/me/a/actions/runs/7",
		};
		github.runs.set(7, run);

		expect(await github.getRun("me/a", 7)).toEqual(run);
		await expect(github.getRun("me/a", 8)).rejects.toMatchObject({
			status: 404,
		});
	});

	test("keeps the RUNNER_STATUS_TOKEN of each repo", async () => {
		const github = new FakeGitHub();
		await github.setRunnerStatusToken("me/a", "status-token");
		expect(github.secrets.get("me/a")).toBe("status-token");
	});

	test("records that a repo was forgotten", () => {
		const github = new FakeGitHub();
		github.forget("me/a");
		expect(github.calls).toEqual([{ method: "forget", args: ["me/a"] }]);
	});

	test("answers the rate limit a test sets", () => {
		const github = new FakeGitHub();
		expect(github.rateLimit()).toBeUndefined();
		const budget = { limit: 5000, remaining: 10, resetAt: new Date() };
		github.budget = budget;
		expect(github.rateLimit()).toBe(budget);
	});

	test("records every call, and fails the next one of a method when told", async () => {
		const github = new FakeGitHub();
		const limited = new GitHubError("rate limited", 403, new Date());
		github.failNext("poll", limited);

		await expect(github.poll("me/a")).rejects.toBe(limited);
		expect((await github.poll("me/a")).queued).toEqual([]);
		expect(github.calls).toEqual([
			{ method: "poll", args: ["me/a"] },
			{ method: "poll", args: ["me/a"] },
		]);
	});
});
