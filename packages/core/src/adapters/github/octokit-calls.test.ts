import sodium from "libsodium-wrappers";
import { describe, expect, test } from "vite-plus/test";
import { fakeHttp, json, type SentRequest } from "./fake-http.ts";
import { GitHubError } from "./github.ts";
import { OctokitGitHub } from "./octokit.ts";

const REPO = "/repos/me/app";

function setup() {
	const http = fakeHttp();
	const github = new OctokitGitHub({ token: () => "t0ken", fetch: http.fetch });
	/** The requests sent, without their headers. */
	const sent = () =>
		http.requests.map(({ method, path, body }) => ({ method, path, body }));
	return { http, github, sent };
}

describe("runners", () => {
	test("createJitRunner registers a one-time runner with the label backyard", async () => {
		const { http, github, sent } = setup();
		http.on(
			"POST",
			`${REPO}/actions/runners/generate-jitconfig`,
			json(201, {
				runner: { id: 42, name: "backyard-jit-1", labels: [] },
				encoded_jit_config: "eyJqaXQiOiJjb25maWcifQ==",
			}),
		);

		expect(await github.createJitRunner("me/app", "backyard-jit-1")).toEqual({
			runnerId: 42,
			encodedJitConfig: "eyJqaXQiOiJjb25maWcifQ==",
		});
		expect(sent()).toEqual([
			{
				method: "POST",
				path: `${REPO}/actions/runners/generate-jitconfig`,
				body: {
					name: "backyard-jit-1",
					runner_group_id: 1,
					labels: ["backyard"],
					work_folder: "_work",
				},
			},
		]);
	});

	test.each([
		["createRegistrationToken", "registration-token"],
		["createRemoveToken", "remove-token"],
	] as const)("%s asks for a %s", async (method, endpoint) => {
		const { http, github, sent } = setup();
		http.on(
			"POST",
			`${REPO}/actions/runners/${endpoint}`,
			json(201, {
				token: "AABBCC",
				expires_at: "2026-12-08T11:00:00.000+01:00",
			}),
		);

		expect(await github[method]("me/app")).toEqual({
			token: "AABBCC",
			expiresAt: new Date("2026-12-08T10:00:00Z"),
		});
		expect(sent()).toEqual([
			{
				method: "POST",
				path: `${REPO}/actions/runners/${endpoint}`,
				body: undefined,
			},
		]);
	});

	test("deleteRunner deletes the registration", async () => {
		const { http, github, sent } = setup();
		http.on("DELETE", `${REPO}/actions/runners/42`, json(204, undefined));

		await github.deleteRunner("me/app", 42);
		expect(sent()).toEqual([
			{ method: "DELETE", path: `${REPO}/actions/runners/42`, body: undefined },
		]);
	});
});

describe("runs", () => {
	test("cancelRun cancels the run", async () => {
		const { http, github, sent } = setup();
		http.on("POST", `${REPO}/actions/runs/7/cancel`, json(202, {}));

		await github.cancelRun("me/app", 7);
		expect(sent()).toEqual([
			{
				method: "POST",
				path: `${REPO}/actions/runs/7/cancel`,
				body: undefined,
			},
		]);
	});

	test("rerunRun re-runs the run", async () => {
		const { http, github, sent } = setup();
		http.on("POST", `${REPO}/actions/runs/7/rerun`, json(201, {}));

		await github.rerunRun("me/app", 7);
		expect(sent()).toEqual([
			{ method: "POST", path: `${REPO}/actions/runs/7/rerun`, body: undefined },
		]);
	});

	test("getRun reads the run's status, result and link", async () => {
		const { http, github } = setup();
		http.on(
			"GET",
			`${REPO}/actions/runs/7`,
			json(200, {
				id: 7,
				status: "completed",
				conclusion: "success",
				html_url: "https://github.com/me/app/actions/runs/7",
			}),
		);

		expect(await github.getRun("me/app", 7)).toEqual({
			id: 7,
			status: "completed",
			conclusion: "success",
			url: "https://github.com/me/app/actions/runs/7",
		});
	});

	test("runnerReleases lists the runner's releases without drafts and pre-releases", async () => {
		const { http, github } = setup();
		http.on(
			"GET",
			"/repos/actions/runner/releases?per_page=30",
			json(200, [
				{
					tag_name: "v2.340.0",
					draft: true,
					prerelease: false,
					published_at: null,
				},
				{
					tag_name: "v2.339.1",
					draft: false,
					prerelease: true,
					published_at: "2026-12-10T10:00:00Z",
				},
				{
					tag_name: "v2.339.0",
					draft: false,
					prerelease: false,
					published_at: "2026-12-01T10:00:00Z",
				},
			]),
		);

		expect(await github.runnerReleases()).toEqual([
			{ version: "2.339.0", publishedAt: new Date("2026-12-01T10:00:00Z") },
		]);
	});

	test("getJob reads the job's result, its runner and its times", async () => {
		const { http, github } = setup();
		http.on(
			"GET",
			`${REPO}/actions/jobs/31`,
			json(200, {
				id: 31,
				run_id: 7,
				status: "completed",
				conclusion: "failure",
				runner_name: "backyard-0a1b2c3d",
				started_at: "2026-12-09T10:00:05Z",
				completed_at: "2026-12-09T10:01:35Z",
			}),
		);

		expect(await github.getJob("me/app", 31)).toEqual({
			id: 31,
			status: "completed",
			conclusion: "failure",
			runnerName: "backyard-0a1b2c3d",
			startedAt: new Date("2026-12-09T10:00:05Z"),
			completedAt: new Date("2026-12-09T10:01:35Z"),
		});
	});

	test("getJob answers null for the times and runner a waiting job lacks", async () => {
		const { http, github } = setup();
		http.on(
			"GET",
			`${REPO}/actions/jobs/31`,
			json(200, {
				id: 31,
				run_id: 7,
				status: "queued",
				conclusion: null,
				runner_name: null,
				started_at: "2026-12-09T10:00:00Z",
				completed_at: null,
			}),
		);

		expect(await github.getJob("me/app", 31)).toMatchObject({
			runnerName: null,
			completedAt: null,
		});
	});

	test("a refused write names the request and GitHub's answer", async () => {
		const { http, github } = setup();
		http.on(
			"POST",
			`${REPO}/actions/runs/7/cancel`,
			json(409, {
				message: "Cannot cancel a workflow run that is completed.",
			}),
		);

		const error: unknown = await github.cancelRun("me/app", 7).catch((e) => e);
		expect(error).toBeInstanceOf(GitHubError);
		expect(error).toMatchObject({
			status: 409,
			message: `POST ${REPO}/actions/runs/7/cancel answered 409: Cannot cancel a workflow run that is completed.`,
		});
	});
});

describe("setRunnerStatusToken", () => {
	const SECRET = "github_pat_RUNNER_STATUS";

	async function withRepoKey() {
		await sodium.ready;
		const keys = sodium.crypto_box_keypair();
		const { http, github } = setup();
		http.on(
			"GET",
			`${REPO}/actions/secrets/public-key`,
			json(200, {
				key_id: "568250167242549743",
				key: sodium.to_base64(keys.publicKey, sodium.base64_variants.ORIGINAL),
			}),
		);
		const put = (request: SentRequest | undefined) => {
			const body = request?.body as { encrypted_value: string; key_id: string };
			const sealed = sodium.from_base64(
				body.encrypted_value,
				sodium.base64_variants.ORIGINAL,
			);
			return {
				keyId: body.key_id,
				value: sodium.to_string(
					sodium.crypto_box_seal_open(sealed, keys.publicKey, keys.privateKey),
				),
			};
		};
		return { http, github, put };
	}

	test("sets the secret, encrypted with the repo's public key", async () => {
		const { http, github, put } = await withRepoKey();
		http.on(
			"PUT",
			`${REPO}/actions/secrets/RUNNER_STATUS_TOKEN`,
			json(201, undefined),
		);

		await github.setRunnerStatusToken("me/app", SECRET);
		const request = http.requests.find((each) => each.method === "PUT");
		expect(request?.path).toBe(`${REPO}/actions/secrets/RUNNER_STATUS_TOKEN`);
		expect(JSON.stringify(request?.body)).not.toContain(SECRET);
		expect(put(request)).toEqual({
			keyId: "568250167242549743",
			value: SECRET,
		});
	});

	test("never puts the secret in the error", async () => {
		const { http, github } = await withRepoKey();
		http.on(
			"PUT",
			`${REPO}/actions/secrets/RUNNER_STATUS_TOKEN`,
			json(403, {
				message: "Resource not accessible by personal access token",
			}),
		);

		const error: unknown = await github
			.setRunnerStatusToken("me/app", SECRET)
			.catch((e) => e);
		expect(error).toBeInstanceOf(GitHubError);
		expect(`${String(error)} ${JSON.stringify(error)}`).not.toContain(SECRET);
	});
});
