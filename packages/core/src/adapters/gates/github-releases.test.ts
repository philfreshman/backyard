import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, test } from "vite-plus/test";
import { fakeHttp, json } from "../github/fake-http.ts";
import { GateError } from "./gates.ts";
import { GitHubReleases } from "./github-releases.ts";

const NOTES_PATH = "/repos/actions/runner/releases/tags/v2.338.2";
const SHA = "25a065af409ffa317ab4d5a3b614dd15fc9c40f2172bc1b35a1b1258e919a388";

/** Release notes as actions/runner writes them, one SHA per package. */
const NOTES = [
	"## Using your self hosted runner",
	"- actions-runner-linux-x64-2.338.2.tar.gz <!-- BEGIN SHA linux-x64 -->1111111111111111111111111111111111111111111111111111111111111111<!-- END SHA linux-x64 -->",
	`- actions-runner-osx-arm64-2.338.2.tar.gz <!-- BEGIN SHA osx-arm64 -->${SHA}<!-- END SHA osx-arm64 -->`,
	"- actions-runner-osx-x64-2.338.2.tar.gz <!-- BEGIN SHA osx-x64 -->2222222222222222222222222222222222222222222222222222222222222222<!-- END SHA osx-x64 -->",
].join("\n");

describe("GitHubReleases.sha256", () => {
	test("reads the macOS arm64 package's SHA-256 from the release notes", async () => {
		const http = fakeHttp();
		http.on(
			"GET",
			NOTES_PATH,
			json(200, { tag_name: "v2.338.2", body: NOTES }),
		);

		const sha = await new GitHubReleases({ fetch: http.fetch }).sha256(
			"2.338.2",
		);

		expect(sha).toBe(SHA);
		expect(http.requests[0]?.headers).toMatchObject({
			accept: "application/vnd.github+json",
		});
	});

	test("fails when the release notes give no SHA-256 for the package", async () => {
		const http = fakeHttp();
		const notes = NOTES.replace(SHA, "not-a-sha");
		http.on("GET", NOTES_PATH, json(200, { body: notes }));

		await expect(
			new GitHubReleases({ fetch: http.fetch }).sha256("2.338.2"),
		).rejects.toThrow(
			new GateError(
				"The release notes of actions/runner v2.338.2 give no SHA-256 for osx-arm64",
			),
		);
	});

	test("fails with GitHub's answer when there is no such release", async () => {
		const http = fakeHttp();

		await expect(
			new GitHubReleases({ fetch: http.fetch }).sha256("2.338.2"),
		).rejects.toThrow(
			new GateError(
				"Reading the release notes of actions/runner v2.338.2: HTTP 404",
			),
		);
	});

	test("refuses a version that is not a release number", async () => {
		const http = fakeHttp();

		await expect(
			new GitHubReleases({ fetch: http.fetch }).sha256("../../x"),
		).rejects.toThrow(GateError);
		expect(http.requests).toEqual([]);
	});
});

describe("GitHubReleases.download", () => {
	let folder: string;

	beforeEach(async () => {
		folder = await mkdtemp(join(tmpdir(), "backyard-releases-"));
	});

	afterEach(async () => {
		await rm(folder, { recursive: true, force: true });
	});

	const PACKAGE_PATH =
		"/actions/runner/releases/download/v2.338.2/actions-runner-osx-arm64-2.338.2.tar.gz";

	test("writes the macOS arm64 package into the file", async () => {
		const http = fakeHttp();
		http.on("GET", PACKAGE_PATH, new Response("package bytes"));
		const file = join(folder, "runner.tar.gz");

		await new GitHubReleases({ fetch: http.fetch }).download("2.338.2", file);

		expect(await readFile(file, "utf8")).toBe("package bytes");
	});

	test("fails with GitHub's answer when the package is missing", async () => {
		const http = fakeHttp();

		await expect(
			new GitHubReleases({ fetch: http.fetch }).download(
				"2.338.2",
				join(folder, "runner.tar.gz"),
			),
		).rejects.toThrow(
			new GateError(
				"Downloading actions-runner-osx-arm64-2.338.2.tar.gz: HTTP 404",
			),
		);
	});
});
