import { afterEach, describe, expect, test, vi } from "vite-plus/test";
import { fakeHttp, json } from "./fake-http.ts";
import { GitHubError } from "./github.ts";
import { OctokitGitHub } from "./octokit.ts";

const TOKEN = "github_pat_SECRET123";
const QUEUED = "/repos/me/app/actions/runs?status=queued&per_page=100";
const IN_PROGRESS =
	"/repos/me/app/actions/runs?status=in_progress&per_page=100";
const emptyRuns = () => json(200, { total_count: 0, workflow_runs: [] });

function setup(token: (repo: string) => string = () => TOKEN) {
	const http = fakeHttp();
	http.on("GET", QUEUED, emptyRuns);
	http.on("GET", IN_PROGRESS, emptyRuns);
	const github = new OctokitGitHub({ token, fetch: http.fetch });
	return { http, github };
}

/** The error `poll` throws when GitHub answers the queued runs so. */
async function errorFor(answer: () => Response): Promise<GitHubError> {
	const { http, github } = setup();
	http.on("GET", QUEUED, answer);
	const error: unknown = await github.poll("me/app").catch((e) => e);
	expect(error).toBeInstanceOf(GitHubError);
	return error as GitHubError;
}

/** Everything an error carries that could end up in a log. */
function printed(error: unknown): string {
	const own =
		typeof error === "object" && error !== null
			? Object.getOwnPropertyNames(error).map((key) =>
					String((error as Record<string, unknown>)[key]),
				)
			: [];
	return [String(error), JSON.stringify(error), ...own].join("\n");
}

afterEach(() => {
	vi.useRealTimers();
	vi.restoreAllMocks();
});

describe("rateLimit", () => {
	test("is unknown before the first answer", () => {
		expect(setup().github.rateLimit()).toBeUndefined();
	});

	test("reads the budget from the latest answer, a 304 included", async () => {
		const { http, github } = setup();
		for (const path of [QUEUED, IN_PROGRESS]) {
			http.on("GET", path, () =>
				json(200, { workflow_runs: [] }, { etag: '"runs"' }),
			);
		}
		await github.poll("me/app");
		for (const path of [QUEUED, IN_PROGRESS]) {
			http.on("GET", path, () =>
				json(304, undefined, {
					"x-ratelimit-remaining": "1234",
					"x-ratelimit-reset": "1796734800",
				}),
			);
		}
		await github.poll("me/app");

		expect(github.rateLimit()).toEqual({
			limit: 5000,
			remaining: 1234,
			resetAt: new Date(1796734800 * 1000),
		});
	});

	test("reads the budget from an error answer too", async () => {
		const { http, github } = setup();
		for (const path of [QUEUED, IN_PROGRESS]) {
			http.on("GET", path, () =>
				json(
					403,
					{ message: "API rate limit exceeded for user ID 1." },
					{ "x-ratelimit-remaining": "0" },
				),
			);
		}
		await github.poll("me/app").catch(() => undefined);
		expect(github.rateLimit()?.remaining).toBe(0);
	});
});

describe("errors", () => {
	test("a 403 for the rate limit says when to try again", async () => {
		const error = await errorFor(() =>
			json(
				403,
				{ message: "API rate limit exceeded for user ID 1." },
				{ "x-ratelimit-remaining": "0", "x-ratelimit-reset": "1796731200" },
			),
		);
		expect(error.status).toBe(403);
		expect(error.retryAt).toEqual(new Date(1796731200 * 1000));
		expect(error.message).toBe(
			"GET /repos/me/app/actions/runs?status=queued&per_page=100 answered 403: API rate limit exceeded for user ID 1.",
		);
	});

	test("a used-up budget without a reset time waits a minute", async () => {
		vi.useFakeTimers({
			toFake: ["Date"],
			now: new Date("2026-12-08T10:00:00Z"),
		});
		const error = await errorFor(() =>
			json(
				403,
				{ message: "API rate limit exceeded for user ID 1." },
				{ "x-ratelimit-remaining": "0", "x-ratelimit-reset": "" },
			),
		);
		expect(error.retryAt).toEqual(new Date("2026-12-08T10:01:00Z"));
	});

	test("a secondary rate limit waits as long as retry-after says", async () => {
		vi.useFakeTimers({
			toFake: ["Date"],
			now: new Date("2026-12-08T10:00:00Z"),
		});
		const error = await errorFor(() =>
			json(
				429,
				{ message: "You have exceeded a secondary rate limit." },
				{ "retry-after": "30" },
			),
		);
		expect(error.status).toBe(429);
		expect(error.retryAt).toEqual(new Date("2026-12-08T10:00:30Z"));
	});

	test("a secondary rate limit without retry-after waits a minute", async () => {
		vi.useFakeTimers({
			toFake: ["Date"],
			now: new Date("2026-12-08T10:00:00Z"),
		});
		const error = await errorFor(() =>
			json(403, { message: "You have exceeded a secondary rate limit." }),
		);
		expect(error.retryAt).toEqual(new Date("2026-12-08T10:01:00Z"));
	});

	test("a 403 for a missing permission is no rate limit", async () => {
		const error = await errorFor(() =>
			json(403, {
				message: "Resource not accessible by personal access token",
			}),
		);
		expect(error.status).toBe(403);
		expect(error.retryAt).toBeUndefined();
	});

	test("names the request and GitHub's answer", async () => {
		const error = await errorFor(() => json(404, { message: "Not Found" }));
		expect(error.status).toBe(404);
		expect(error.message).toBe(
			"GET /repos/me/app/actions/runs?status=queued&per_page=100 answered 404: Not Found",
		);
	});

	test("gives up on a request GitHub does not answer in time", async () => {
		const silent = (_input: unknown, init?: RequestInit) =>
			new Promise<Response>((_resolve, reject) =>
				init?.signal?.addEventListener("abort", () =>
					reject(init.signal?.reason),
				),
			);
		const github = new OctokitGitHub({
			token: () => TOKEN,
			fetch: silent as typeof fetch,
			requestTimeoutMs: 20,
		});

		const error: unknown = await github.getRun("me/app", 7).catch((e) => e);
		expect(error).toBeInstanceOf(GitHubError);
		expect(error).toMatchObject({
			status: 0,
			message:
				"GET /repos/me/app/actions/runs/7 could not reach GitHub: no answer within 0.02 s",
		});
	});

	test("says so when GitHub cannot be reached", async () => {
		const error = await errorFor(() => {
			throw new TypeError("fetch failed", {
				cause: new Error("getaddrinfo ENOTFOUND api.github.com"),
			});
		});
		expect(error.status).toBe(0);
		expect(error.message).toBe(
			"GET /repos/me/app/actions/runs?status=queued&per_page=100 could not reach GitHub: getaddrinfo ENOTFOUND api.github.com",
		);
	});
});

describe("the token", () => {
	test("goes to GitHub in the authorization header", async () => {
		const { http, github } = setup();
		await github.poll("me/app");
		expect(http.requests[0]?.headers.authorization).toBe(`bearer ${TOKEN}`);
	});

	test("is asked for with the repo of the call, as a GitHub App's token depends on the owner", async () => {
		const asked: string[] = [];
		const { http, github } = setup((repo) => {
			asked.push(repo);
			return `token-for-${repo}`;
		});
		http.on("GET", "/repos/org/lib/actions/runs/7", () =>
			json(200, { id: 7, status: "queued", conclusion: null, html_url: "" }),
		);
		await github.poll("me/app");
		await github.getRun("org/lib", 7);

		expect(asked).toEqual(["me/app", "org/lib"]);
		expect(http.requests.at(-1)?.headers.authorization).toBe(
			"bearer token-for-org/lib",
		);
	});

	test("an error from the token function reaches the caller unchanged", async () => {
		const locked = new Error("The keychain is locked");
		const { http, github } = setup(() => {
			throw locked;
		});
		await expect(github.poll("me/app")).rejects.toBe(locked);
		expect(http.requests).toEqual([]);
	});

	test("is asked for on every request, so a new one takes effect at once", async () => {
		let token = "first";
		const { http, github } = setup(() => token);
		await github.poll("me/app");
		token = "second";
		await github.poll("me/app");
		expect(
			http.requests.map((request) => request.headers.authorization),
		).toEqual([
			"bearer first",
			"bearer first",
			"bearer second",
			"bearer second",
		]);
	});

	test("never appears in the error for a refused request", async () => {
		const error = await errorFor(() =>
			json(401, { message: "Bad credentials" }),
		);
		expect(printed(error)).not.toContain(TOKEN);
	});

	test.each([
		[
			"an answer that repeats it",
			() => json(422, { message: `Invalid token ${TOKEN}` }),
		],
		[
			"a network failure that names it",
			() => {
				throw new TypeError(`fetch failed for ${TOKEN}`);
			},
		],
	])("is redacted from the error for %s", async (_, answer) => {
		const error = await errorFor(answer);
		expect(printed(error)).not.toContain(TOKEN);
		expect(error.message).toContain("[REDACTED]");
	});

	test("never reaches the console", async () => {
		const spies = (["log", "info", "warn", "error", "debug"] as const).map(
			(level) => vi.spyOn(console, level).mockImplementation(() => undefined),
		);
		const { http, github } = setup();
		http.on("GET", QUEUED, () =>
			json(
				200,
				{ workflow_runs: [] },
				{ deprecation: "true", sunset: "Sat, 01 Jan 2028 00:00:00 GMT" },
			),
		);
		http.on("GET", IN_PROGRESS, () =>
			json(401, { message: "Bad credentials" }),
		);
		await github.poll("me/app").catch(() => undefined);

		for (const spy of spies) expect(spy).not.toHaveBeenCalled();
	});
});
