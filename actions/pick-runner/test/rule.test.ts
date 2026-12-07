import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { describe, expect, test } from "vite-plus/test";
import { runner, runnerList } from "./runner-list.ts";

const ruleScript = fileURLToPath(new URL("../rule.sh", import.meta.url));

/**
 * Runs one function of rule.sh and returns its exit status. Anything on
 * stderr fails the test, so a broken script cannot pass as "untrusted".
 */
function runRule(fn: string, args: string[], stdin = ""): number | null {
	const result = spawnSync(
		"bash",
		["-c", `source "$0" && ${fn} "$@"`, ruleScript, ...args],
		{ input: stdin, encoding: "utf8" },
	);
	expect(result.stderr).toBe("");
	return result.status;
}

const repo = "philfreshman/fundo";

/**
 * Whether rule.sh trusts the event. Only 0 (trusted) and 1 (not trusted)
 * count, so a crash that prints nothing cannot pass as "not trusted".
 */
function isTrusted(event: string, headRepo = ""): boolean {
	const status = runRule("is_trusted_event", [event, repo, headRepo]);
	expect([0, 1]).toContain(status);
	return status === 0;
}

describe("is_trusted_event", () => {
	test("trusts a push", () => {
		expect(isTrusted("push")).toBe(true);
	});

	test("trusts a pull request from a branch of the same repo", () => {
		expect(isTrusted("pull_request", repo)).toBe(true);
	});

	test("does not trust a pull request from a fork", () => {
		expect(isTrusted("pull_request", "stranger/fundo")).toBe(false);
	});

	test("does not trust a pull request whose fork was deleted", () => {
		expect(isTrusted("pull_request", "")).toBe(false);
	});

	test("does not trust a pull request when no repo name is known", () => {
		expect(runRule("is_trusted_event", ["pull_request", "", ""])).toBe(1);
	});

	// Deliberately untrusted for now, even when started by the repo owner
	// from the repo itself (see the README).
	test.each([
		"pull_request_target",
		"workflow_dispatch",
		"schedule",
		"merge_group",
		"workflow_run",
		"release",
		"issue_comment",
		"",
	])("does not trust the event %j", (event) => {
		expect(isTrusted(event, repo)).toBe(false);
	});
});

function gateStatus(...runners: ReturnType<typeof runner>[]): number | null {
	return runRule("gate_is_online", ["backyard-gate"], runnerList(...runners));
}

describe("gate_is_online", () => {
	test("is yes when a runner with the gate label is online", () => {
		const gate = runner("gate-fundo", "online", ["backyard-gate"]);
		expect(gateStatus(gate)).toBe(0);
	});

	test("is no when the gate is offline", () => {
		const gate = runner("gate-fundo", "offline", ["backyard-gate"]);
		expect(gateStatus(gate)).toBe(1);
	});

	test("is no when the repo has no gate, only other runners", () => {
		expect(gateStatus(runner("job-1", "online", ["backyard"]))).toBe(1);
	});

	test("is no when the repo has no runners at all", () => {
		expect(gateStatus()).toBe(1);
	});

	test("answers 2 when the answer holds no runner list", () => {
		const answer = JSON.stringify({ message: "Bad credentials" });
		expect(runRule("gate_is_online", ["backyard-gate"], answer)).toBe(2);
	});

	test("answers 2 when the answer is not JSON", () => {
		expect(runRule("gate_is_online", ["backyard-gate"], "<html>")).toBe(2);
	});
});
