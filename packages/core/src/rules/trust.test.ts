import { describe, expect, test } from "vite-plus/test";
import { isTrustedRun } from "./trust.ts";

const repo = "me/app";

describe("isTrustedRun", () => {
	test("trusts a push", () => {
		expect(isTrustedRun({ event: "push", headRepository: repo }, repo)).toBe(
			true,
		);
	});

	test("trusts a pull request from a branch of the same repo", () => {
		const run = { event: "pull_request", headRepository: repo };
		expect(isTrustedRun(run, repo)).toBe(true);
	});

	test("trusts a pull request from the same repo written in another case", () => {
		const run = { event: "pull_request", headRepository: "Me/App" };
		expect(isTrustedRun(run, repo)).toBe(true);
	});

	test("does not trust a pull request from a fork", () => {
		const run = { event: "pull_request", headRepository: "stranger/app" };
		expect(isTrustedRun(run, repo)).toBe(false);
	});

	test("does not trust a pull request whose head repository GitHub does not name", () => {
		const run = { event: "pull_request", headRepository: null };
		expect(isTrustedRun(run, repo)).toBe(false);
	});

	test.each([
		"pull_request_target",
		"workflow_dispatch",
		"schedule",
		"merge_group",
		"workflow_run",
		"issue_comment",
		"",
	])("does not trust a run started by %j, as pick-runner does not", (event) => {
		expect(isTrustedRun({ event, headRepository: repo }, repo)).toBe(false);
	});

	test("does not trust a workflow_run started by a fork's pull request", () => {
		const run = { event: "workflow_run", headRepository: "stranger/app" };
		expect(isTrustedRun(run, repo)).toBe(false);
	});
});
