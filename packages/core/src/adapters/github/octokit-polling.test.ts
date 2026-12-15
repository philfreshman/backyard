import { describe, expect, test } from "vite-plus/test";
import { fakeHttp, json } from "./fake-http.ts";
import { GitHubError } from "./github.ts";
import { OctokitGitHub } from "./octokit.ts";

const QUEUED = "/repos/me/app/actions/runs?status=queued&per_page=100";
const IN_PROGRESS =
	"/repos/me/app/actions/runs?status=in_progress&per_page=100";
const jobsOf = (runId: number) =>
	`/repos/me/app/actions/runs/${runId}/jobs?per_page=100`;

function run(id: number, event = "push", headRepository = "me/app") {
	return {
		id,
		event,
		status: "queued",
		name: "CI",
		head_branch: "main",
		html_url: `https://github.com/me/app/actions/runs/${id}`,
		head_repository: { full_name: headRepository },
	};
}

function job(
	id: number,
	runId: number,
	labels: string[],
	status = "queued",
	createdAt = "2026-12-08T10:00:00Z",
) {
	return {
		id,
		run_id: runId,
		name: `job ${id}`,
		status,
		labels,
		created_at: createdAt,
		runner_name: status === "queued" ? null : `runner-${id}`,
	};
}

const runs = (...list: unknown[]) =>
	json(200, { total_count: list.length, workflow_runs: list });
const jobs = (...list: unknown[]) =>
	json(200, { total_count: list.length, jobs: list });

function setup() {
	const http = fakeHttp();
	http.on("GET", QUEUED, runs());
	http.on("GET", IN_PROGRESS, runs());
	const github = new OctokitGitHub({ token: () => "t0ken", fetch: http.fetch });
	return { http, github };
}

/** The queued jobs of one poll of `me/app`. */
async function queued(github: OctokitGitHub) {
	return (await github.poll("me/app")).queued;
}

describe("poll", () => {
	test("lists the queued jobs a Backyard runner can take, with their run", async () => {
		const { http, github } = setup();
		http.on("GET", QUEUED, runs(run(1)));
		http.on("GET", IN_PROGRESS, runs(run(2, "pull_request", "fork/app")));
		http.on(
			"GET",
			jobsOf(1),
			jobs(
				job(11, 1, ["backyard"], "queued", "2026-12-08T10:00:01Z"),
				job(12, 1, ["ubuntu-latest"]),
				job(13, 1, ["self-hosted", "backyard"]),
				job(14, 1, ["backyard", "gpu"]),
			),
		);
		http.on(
			"GET",
			jobsOf(2),
			jobs(job(21, 2, ["backyard"], "in_progress"), job(22, 2, ["backyard"])),
		);

		expect(await queued(github)).toEqual([
			{
				id: 11,
				repo: "me/app",
				name: "job 11",
				queuedAt: new Date("2026-12-08T10:00:01Z"),
				runId: 1,
				workflowName: "CI",
				headBranch: "main",
				event: "push",
				headRepository: "me/app",
				runUrl: "https://github.com/me/app/actions/runs/1",
			},
			{
				id: 13,
				repo: "me/app",
				name: "job 13",
				queuedAt: new Date("2026-12-08T10:00:00Z"),
				runId: 1,
				workflowName: "CI",
				headBranch: "main",
				event: "push",
				headRepository: "me/app",
				runUrl: "https://github.com/me/app/actions/runs/1",
			},
			{
				id: 22,
				repo: "me/app",
				name: "job 22",
				queuedAt: new Date("2026-12-08T10:00:00Z"),
				runId: 2,
				workflowName: "CI",
				headBranch: "main",
				event: "pull_request",
				headRepository: "fork/app",
				runUrl: "https://github.com/me/app/actions/runs/2",
			},
		]);
	});
});

describe("poll's other jobs", () => {
	test("lists the jobs of the same runs that a Backyard runner cannot take, with how far they got", async () => {
		const { http, github } = setup();
		http.on("GET", IN_PROGRESS, runs(run(2)));
		http.on(
			"GET",
			jobsOf(2),
			jobs(
				job(21, 2, ["backyard"], "in_progress"),
				{
					...job(22, 2, ["ubuntu-latest"], "queued"),
					conclusion: null,
					started_at: "2026-12-08T10:00:00Z",
					completed_at: null,
				},
				{
					...job(23, 2, ["ubuntu-latest"], "completed"),
					conclusion: "success",
					started_at: "2026-12-08T10:00:05Z",
					completed_at: "2026-12-08T10:01:05Z",
				},
			),
		);

		const { others } = await github.poll("me/app");

		expect(others).toEqual([
			{
				id: 22,
				repo: "me/app",
				name: "job 22",
				queuedAt: new Date("2026-12-08T10:00:00Z"),
				runId: 2,
				workflowName: "CI",
				headBranch: "main",
				event: "push",
				headRepository: "me/app",
				runUrl: "https://github.com/me/app/actions/runs/2",
				status: "queued",
				conclusion: null,
				startedAt: null,
				completedAt: null,
			},
			{
				id: 23,
				repo: "me/app",
				name: "job 23",
				queuedAt: new Date("2026-12-08T10:00:00Z"),
				runId: 2,
				workflowName: "CI",
				headBranch: "main",
				event: "push",
				headRepository: "me/app",
				runUrl: "https://github.com/me/app/actions/runs/2",
				status: "completed",
				conclusion: "success",
				startedAt: new Date("2026-12-08T10:00:05Z"),
				completedAt: new Date("2026-12-08T10:01:05Z"),
			},
		]);
	});
});

describe("poll's running jobs", () => {
	test("lists the in-progress jobs a Backyard runner can take, with the runner's name", async () => {
		const { http, github } = setup();
		http.on("GET", IN_PROGRESS, runs(run(2)));
		http.on(
			"GET",
			jobsOf(2),
			jobs(
				job(21, 2, ["backyard"], "in_progress"),
				job(22, 2, ["backyard"]),
				job(23, 2, ["ubuntu-latest"], "in_progress"),
				job(24, 2, ["backyard"], "completed"),
			),
		);

		const { queued, running } = await github.poll("me/app");
		expect(queued.map((each) => each.id)).toEqual([22]);
		expect(running).toEqual([
			{
				id: 21,
				repo: "me/app",
				name: "job 21",
				queuedAt: new Date("2026-12-08T10:00:00Z"),
				runId: 2,
				workflowName: "CI",
				headBranch: "main",
				event: "push",
				headRepository: "me/app",
				runUrl: "https://github.com/me/app/actions/runs/2",
				runnerName: "runner-21",
				steps: [],
			},
		]);
	});

	test("lists each running job's steps as GitHub shows them so far", async () => {
		const { http, github } = setup();
		http.on("GET", IN_PROGRESS, runs(run(2)));
		http.on(
			"GET",
			jobsOf(2),
			jobs({
				...job(21, 2, ["backyard"], "in_progress"),
				steps: [
					{
						number: 1,
						name: "Set up job",
						status: "completed",
						conclusion: "success",
						started_at: "2026-12-08T10:00:05Z",
						completed_at: "2026-12-08T10:00:07Z",
					},
					{
						number: 2,
						name: "Run tests",
						status: "in_progress",
						conclusion: null,
						started_at: "2026-12-08T10:00:07Z",
						completed_at: null,
					},
					{
						number: 3,
						name: "Complete job",
						status: "queued",
						conclusion: null,
					},
				],
			}),
		);

		const [running] = (await github.poll("me/app")).running;
		expect(running?.steps).toEqual([
			{
				number: 1,
				name: "Set up job",
				status: "completed",
				conclusion: "success",
				startedAt: new Date("2026-12-08T10:00:05Z"),
				completedAt: new Date("2026-12-08T10:00:07Z"),
			},
			{
				number: 2,
				name: "Run tests",
				status: "in_progress",
				conclusion: null,
				startedAt: new Date("2026-12-08T10:00:07Z"),
				completedAt: null,
			},
			{
				number: 3,
				name: "Complete job",
				status: "queued",
				conclusion: null,
				startedAt: null,
				completedAt: null,
			},
		]);
	});
});

describe("poll and labels", () => {
	test("lists a fork's job on Backyard, as GitHub compares labels without case", async () => {
		const { http, github } = setup();
		http.on("GET", QUEUED, runs(run(1, "pull_request", "fork/app")));
		http.on("GET", jobsOf(1), jobs(job(11, 1, ["Backyard"])));

		expect(await queued(github)).toMatchObject([
			{ id: 11, event: "pull_request", headRepository: "fork/app" },
		]);
	});

	test("lists a job on self-hosted alone, which a one-time runner takes too", async () => {
		const { http, github } = setup();
		http.on("GET", QUEUED, runs(run(1)));
		http.on("GET", jobsOf(1), jobs(job(11, 1, ["self-hosted"])));

		const found = await queued(github);
		expect(found.map((each) => each.id)).toEqual([11]);
	});

	const JIT = "/repos/me/app/actions/runners/generate-jitconfig";
	const jitAnswer = (...labels: string[]) =>
		json(201, {
			runner: {
				id: 42,
				labels: labels.map((name, index) => ({ id: index, name })),
			},
			encoded_jit_config: "config",
		});

	test("deletes a new runner with a label not known yet, and lists its jobs from then on", async () => {
		const { http, github } = setup();
		http.on("POST", JIT, jitAnswer("self-hosted", "Linux", "backyard"));
		http.on("DELETE", "/repos/me/app/actions/runners/42", json(204, undefined));
		http.on("GET", QUEUED, runs(run(1)));
		http.on("GET", jobsOf(1), jobs(job(11, 1, ["self-hosted", "linux"])));
		expect(await queued(github)).toEqual([]);

		const error: unknown = await github
			.createJitRunner("me/app", "backyard-jit-1")
			.catch((e) => e);
		expect(error).toBeInstanceOf(GitHubError);
		expect((error as GitHubError).message).toBe(
			"POST /repos/me/app/actions/runners/generate-jitconfig made runner 42 with labels not known yet (linux); deleted it, so the trust check sees their jobs first",
		);
		expect(
			http.requests.filter((request) => request.method === "DELETE"),
		).toHaveLength(1);
		const found = await queued(github);
		expect(found.map((each) => each.id)).toEqual([11]);
	});

	test("keeps a new runner whose labels are all known", async () => {
		const { http, github } = setup();
		http.on("POST", JIT, jitAnswer("Self-Hosted", "backyard"));

		expect(await github.createJitRunner("me/app", "backyard-jit-1")).toEqual({
			runnerId: 42,
			encodedJitConfig: "config",
		});
		expect(http.requests.map((request) => request.method)).toEqual(["POST"]);
	});

	test("still refuses a runner with unknown labels when deleting it fails", async () => {
		const { http, github } = setup();
		http.on("POST", JIT, jitAnswer("self-hosted", "X64", "backyard"));
		http.on(
			"DELETE",
			"/repos/me/app/actions/runners/42",
			json(500, { message: "Server Error" }),
		);

		await expect(
			github.createJitRunner("me/app", "backyard-jit-1"),
		).rejects.toThrow("labels not known yet (x64)");
	});

	test("starts from the runner labels the caller knows", async () => {
		const http = fakeHttp();
		http.on("GET", QUEUED, runs(run(1)));
		http.on("GET", IN_PROGRESS, runs());
		http.on("GET", jobsOf(1), jobs(job(11, 1, ["self-hosted", "linux"])));
		http.on("POST", JIT, jitAnswer("self-hosted", "Linux", "backyard"));
		const github = new OctokitGitHub({
			token: () => "t0ken",
			fetch: http.fetch,
			runnerLabels: ["self-hosted", "backyard", "Linux"],
		});

		expect((await queued(github)).map((each) => each.id)).toEqual([11]);
		await expect(
			github.createJitRunner("me/app", "backyard-jit-1"),
		).resolves.toMatchObject({ runnerId: 42 });
	});
});

describe("poll with conditional requests", () => {
	const withEtag = (response: Response, etag: string) => {
		response.headers.set("etag", etag);
		return response;
	};
	const notModified = () => json(304, undefined);

	test("sends the last answer's ETag and answers the previous result on 304", async () => {
		const { http, github } = setup();
		http.on("GET", QUEUED, withEtag(runs(run(1)), '"runs-1"'));
		http.on(
			"GET",
			jobsOf(1),
			withEtag(jobs(job(11, 1, ["backyard"])), '"jobs-1"'),
		);
		const first = await queued(github);

		http.on("GET", QUEUED, (request) =>
			request.headers["if-none-match"] === '"runs-1"' ? notModified() : runs(),
		);
		http.on("GET", jobsOf(1), (request) =>
			request.headers["if-none-match"] === '"jobs-1"' ? notModified() : jobs(),
		);
		expect(await queued(github)).toEqual(first);
		expect(first.map((each) => each.id)).toEqual([11]);
	});

	test("sends the same headers every time, as the ETag depends on them", async () => {
		const { http, github } = setup();
		http.on("GET", QUEUED, withEtag(runs(), '"runs-1"'));
		await queued(github);
		http.on("GET", QUEUED, notModified());
		await queued(github);

		const sent = http.requests.filter((request) => request.path === QUEUED);
		const { "if-none-match": etag, ...second } = sent[1]?.headers ?? {};
		expect(etag).toBe('"runs-1"');
		expect(second).toEqual(sent[0]?.headers);
	});

	test("asks again without an ETag for a run that left the list and came back", async () => {
		const { http, github } = setup();
		http.on("GET", QUEUED, runs(run(1)));
		http.on("GET", jobsOf(1), withEtag(jobs(), '"jobs-1"'));
		await queued(github);
		http.on("GET", QUEUED, runs());
		await queued(github);
		http.on("GET", QUEUED, runs(run(1)));
		await queued(github);

		const sent = http.requests.filter((request) => request.path === jobsOf(1));
		expect(sent.map((request) => request.headers["if-none-match"])).toEqual([
			undefined,
			undefined,
		]);
	});

	test("forgets a repo's ETags when told to", async () => {
		const { http, github } = setup();
		http.on("GET", QUEUED, withEtag(runs(), '"runs-1"'));
		await github.poll("me/app");
		github.forget("me/app");
		await github.poll("me/app");

		const sent = http.requests.filter((request) => request.path === QUEUED);
		expect(sent.map((request) => request.headers["if-none-match"])).toEqual([
			undefined,
			undefined,
		]);
	});

	test("does not keep the ETags of a poll that ends after the repo was forgotten", async () => {
		const { http, github } = setup();
		http.on("GET", QUEUED, withEtag(runs(), '"runs-1"'));
		const inFlight = github.poll("me/app");
		github.forget("me/app");
		await inFlight;
		await github.poll("me/app");

		const sent = http.requests.filter((request) => request.path === QUEUED);
		expect(sent.map((request) => request.headers["if-none-match"])).toEqual([
			undefined,
			undefined,
		]);
	});

	test("does not keep the ETags of a round that failed", async () => {
		const { http, github } = setup();
		http.on("GET", QUEUED, withEtag(runs(run(1)), '"runs-1"'));
		http.on("GET", jobsOf(1), json(502, { message: "Bad Gateway" }));
		await expect(queued(github)).rejects.toThrow();
		http.on("GET", jobsOf(1), jobs());
		await queued(github);

		const sent = http.requests.filter((request) => request.path === QUEUED);
		expect(sent.map((request) => request.headers["if-none-match"])).toEqual([
			undefined,
			undefined,
		]);
	});
});

describe("poll across pages", () => {
	const next = (path: string) => ({
		link: `<https://api.github.com${path}>; rel="next", <https://api.github.com${path}>; rel="last"`,
	});

	test("reads every page of the runs and of each run's jobs", async () => {
		const { http, github } = setup();
		const json200 = (body: unknown, headers = {}) => json(200, body, headers);
		http.on(
			"GET",
			QUEUED,
			json200({ workflow_runs: [run(1)] }, next(`${QUEUED}&page=2`)),
		);
		http.on("GET", `${QUEUED}&page=2`, runs(run(2)));
		http.on("GET", jobsOf(1), jobs(job(11, 1, ["backyard"])));
		http.on(
			"GET",
			jobsOf(2),
			json200(
				{ jobs: [job(21, 2, ["backyard"])] },
				next(`${jobsOf(2)}&page=2`),
			),
		);
		http.on("GET", `${jobsOf(2)}&page=2`, jobs(job(22, 2, ["backyard"])));

		const found = await queued(github);
		expect(found.map((each) => each.id)).toEqual([11, 21, 22]);
	});

	test("asks for the next page when a full page has not changed", async () => {
		const { http, github } = setup();
		const full = Array.from({ length: 100 }, (_, index) => run(index + 1));
		for (const each of full) http.on("GET", jobsOf(each.id), jobs());
		http.on("GET", QUEUED, () =>
			json(200, { workflow_runs: full }, { etag: '"full"' }),
		);
		await github.poll("me/app");
		http.on("GET", QUEUED, () => json(304, undefined));
		http.on("GET", `${QUEUED}&page=2`, runs(run(101)));
		http.on("GET", jobsOf(101), jobs(job(1011, 101, ["backyard"])));

		expect((await queued(github)).map((each) => each.id)).toEqual([1011]);
	});

	test("lists a job once when it moves to the next page between two requests", async () => {
		const { http, github } = setup();
		http.on("GET", QUEUED, runs(run(1)));
		http.on(
			"GET",
			jobsOf(1),
			json(
				200,
				{ jobs: [job(11, 1, ["backyard"])] },
				next(`${jobsOf(1)}&page=2`),
			),
		);
		http.on("GET", `${jobsOf(1)}&page=2`, jobs(job(11, 1, ["backyard"])));

		expect((await queued(github)).map((each) => each.id)).toEqual([11]);
	});

	test("lists a run once when it moves from queued to in progress between two requests", async () => {
		const { http, github } = setup();
		http.on("GET", QUEUED, runs(run(1)));
		http.on("GET", IN_PROGRESS, runs(run(1)));
		http.on("GET", jobsOf(1), jobs(job(11, 1, ["backyard"])));

		const found = await queued(github);
		expect(found.map((each) => each.id)).toEqual([11]);
	});
});
