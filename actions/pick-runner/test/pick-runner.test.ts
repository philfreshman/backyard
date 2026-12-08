import { spawnSync } from "node:child_process";
import {
	chmodSync,
	existsSync,
	mkdtempSync,
	readFileSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { beforeEach, describe, expect, test } from "vite-plus/test";
import { runner, runnerList } from "./runner-list.ts";

const pickRunnerScript = fileURLToPath(
	new URL("../pick-runner.sh", import.meta.url),
);

/**
 * Stands in for curl on the PATH: records its arguments, environment and
 * stdin, then prints FAKE_CURL_BODY and exits with FAKE_CURL_EXIT.
 */
const fakeCurl = `#!/usr/bin/env bash
printf '%s\\n' "$@" > "$FAKE_CURL_DIR/args"
env > "$FAKE_CURL_DIR/env"
cat > "$FAKE_CURL_DIR/stdin"
printf '%s' "$FAKE_CURL_BODY"
exit "$FAKE_CURL_EXIT"
`;

const token = "github_pat_never-show-me";

let dir: string;

beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), "pick-runner-"));
	writeFileSync(join(dir, "curl"), fakeCurl);
	chmodSync(join(dir, "curl"), 0o755);
	writeFileSync(join(dir, "output"), "");
	writeFileSync(join(dir, "summary"), "");
});

interface Run {
	event?: Record<string, string>;
	inputs?: Record<string, string>;
	api?: { body?: unknown; exit?: number };
}

function gateAnswer(status: string, label = "backyard-gate"): string {
	return runnerList(runner("gate", status, [label]));
}

/** GitHub's answer as curl prints it; an online gate unless told otherwise. */
function asText(body: unknown = gateAnswer("online")): string {
	return typeof body === "string" ? body : JSON.stringify(body);
}

/** Runs pick-runner.sh as action.yml does, with a trusted push by default. */
function pickRunner({ event = {}, inputs = {}, api = {} }: Run = {}) {
	const result = spawnSync("bash", [pickRunnerScript], {
		encoding: "utf8",
		env: {
			PATH: `${dir}:${process.env.PATH}`,
			GITHUB_OUTPUT: join(dir, "output"),
			GITHUB_STEP_SUMMARY: join(dir, "summary"),
			API_URL: "https://api.github.com",
			EVENT_NAME: "push",
			REPOSITORY: "philfreshman/fundo",
			HEAD_REPOSITORY: "",
			TOKEN: token,
			LABEL: "backyard",
			GATE_LABEL: "backyard-gate",
			FALLBACK: "ubuntu-latest",
			...event,
			...inputs,
			FAKE_CURL_DIR: dir,
			FAKE_CURL_BODY: asText(api.body),
			FAKE_CURL_EXIT: String(api.exit ?? 0),
		},
	});
	return {
		status: result.status,
		calledGitHub: existsSync(join(dir, "args")),
		curlArgs: () => readFileSync(join(dir, "args"), "utf8"),
		curlEnv: () => readFileSync(join(dir, "env"), "utf8"),
		curlStdin: () => readFileSync(join(dir, "stdin"), "utf8"),
		log: result.stdout + result.stderr,
		outputs: readFileSync(join(dir, "output"), "utf8"),
		summary: readFileSync(join(dir, "summary"), "utf8"),
	};
}

describe("pick-runner.sh", () => {
	test("answers the Mac's label for a trusted push while the gate is online", () => {
		const run = pickRunner();

		expect(run.status).toBe(0);
		expect(run.outputs).toBe("runner=backyard\nreason=mac\n");
	});

	test.each<{ name: string; event: Record<string, string> }>([
		{
			name: "a fork pull request",
			event: {
				EVENT_NAME: "pull_request",
				HEAD_REPOSITORY: "stranger/fundo",
			},
		},
		{ name: "a workflow_dispatch", event: { EVENT_NAME: "workflow_dispatch" } },
	])("answers the fallback for $name without asking GitHub", ({ event }) => {
		const run = pickRunner({ event });

		expect(run.status).toBe(0);
		expect(run.outputs).toBe("runner=ubuntu-latest\nreason=untrusted-event\n");
		expect(run.calledGitHub).toBe(false);
	});

	test("answers the fallback without a token, without asking GitHub", () => {
		const run = pickRunner({ inputs: { TOKEN: "" } });

		expect(run.status).toBe(0);
		expect(run.outputs).toBe("runner=ubuntu-latest\nreason=no-token\n");
		expect(run.calledGitHub).toBe(false);
	});

	test.each([
		{
			name: "GitHub answers with an error status (curl exit 22)",
			api: { body: { message: "Bad credentials" }, exit: 22 },
		},
		{
			name: "the request times out (curl exit 28)",
			api: { body: "", exit: 28 },
		},
		{
			name: "GitHub cannot be reached (curl exit 6)",
			api: { body: "", exit: 6 },
		},
		{
			name: "the answer holds no runner list",
			api: { body: { message: "Not Found" } },
		},
		{ name: "the answer is not JSON", api: { body: "<html>" } },
	])("answers the fallback when $name", ({ api }) => {
		const run = pickRunner({ api });

		expect(run.status).toBe(0);
		expect(run.outputs).toBe("runner=ubuntu-latest\nreason=api-error\n");
	});

	test("asks GitHub for the repo's runners with the token", () => {
		const run = pickRunner();

		expect(run.curlArgs()).toContain(
			"https://api.github.com/repos/philfreshman/fundo/actions/runners?per_page=100",
		);
		expect(run.curlStdin()).toBe(`Authorization: Bearer ${token}\n`);
	});

	test("limits every wait of the request to GitHub", () => {
		const args = pickRunner().curlArgs().split("\n");
		const value = (option: string) => args[args.indexOf(option) + 1];

		expect(value("--connect-timeout")).toBe("5");
		expect(value("--max-time")).toBe("10");
		expect(value("--retry")).toBe("2");
		expect(value("--retry-max-time")).toBe("20");
	});

	test.each([
		{ name: "the Mac", api: {} },
		{ name: "an API error", api: { body: "", exit: 22 } },
	])("never shows the token, answering $name", ({ api }) => {
		const run = pickRunner({ api });

		expect(run.curlArgs()).not.toContain(token);
		expect(run.curlEnv()).not.toContain(token);
		expect(run.log).not.toContain(token);
		expect(run.outputs).not.toContain(token);
		expect(run.summary).not.toContain(token);
	});

	test("uses the label, gate-label and fallback inputs", () => {
		const inputs = {
			LABEL: "my-mac",
			GATE_LABEL: "my-gate",
			FALLBACK: "ubuntu-24.04",
		};

		const online = pickRunner({
			inputs,
			api: { body: gateAnswer("online", "my-gate") },
		});
		expect(online.outputs).toBe("runner=my-mac\nreason=mac\n");

		writeFileSync(join(dir, "output"), "");
		const offline = pickRunner({ inputs, api: { body: gateAnswer("online") } });
		expect(offline.outputs).toBe("runner=ubuntu-24.04\nreason=gate-offline\n");
	});

	test("says in the log when the answer holds no runner list", () => {
		const run = pickRunner({ api: { body: { message: "Not Found" } } });

		expect(run.log).toContain("GitHub's answer holds no runner list.");
	});

	test("answers the fallback while the gate is offline", () => {
		const run = pickRunner({ api: { body: gateAnswer("offline") } });

		expect(run.status).toBe(0);
		expect(run.outputs).toBe("runner=ubuntu-latest\nreason=gate-offline\n");
	});

	test("answers the fallback when the repo has no gate", () => {
		const run = pickRunner({ api: { body: gateAnswer("online", "backyard") } });

		expect(run.status).toBe(0);
		expect(run.outputs).toBe("runner=ubuntu-latest\nreason=gate-offline\n");
	});
});

describe("pick-runner.sh step summary", () => {
	test("is one line with the answer, the reason and why", () => {
		const run = pickRunner({ api: { body: gateAnswer("offline") } });

		expect(run.summary).toBe(
			"pick-runner: `ubuntu-latest`, reason `gate-offline`: no runner labelled `backyard-gate` is online.\n",
		);
	});

	test.each([
		{ reason: "mac", runner: "backyard", run: {} },
		{
			reason: "untrusted-event",
			runner: "ubuntu-latest",
			run: { event: { EVENT_NAME: "schedule" } },
		},
		{
			reason: "no-token",
			runner: "ubuntu-latest",
			run: { inputs: { TOKEN: "" } },
		},
		{
			reason: "api-error",
			runner: "ubuntu-latest",
			run: { api: { body: "", exit: 22 } },
		},
	])("says why for $reason, in the log too", ({ reason, runner, run }) => {
		const { summary, log } = pickRunner(run);

		expect(summary).toMatch(
			new RegExp(
				`^pick-runner: \`${runner}\`, reason \`${reason}\`: [^\\n]*[^.?!\\n]\\.\\n$`,
			),
		);
		expect(log).toContain(summary.trim());
	});
});
