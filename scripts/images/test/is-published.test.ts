import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { beforeEach, describe, expect, test } from "vite-plus/test";

const isPublishedScript = fileURLToPath(
	new URL("../is-published.sh", import.meta.url),
);

/**
 * Stands in for curl on the PATH: writes each call's arguments, then what it
 * read on stdin, to `calls`. A request to GHCR's token endpoint prints
 * FAKE_TOKEN_BODY and exits with FAKE_TOKEN_EXIT; a manifest request prints
 * FAKE_MANIFEST_STATUS, as `--write-out '%{http_code}'` does.
 */
const fakeCurl = `#!/usr/bin/env bash
{ echo "args: $*"; echo "stdin: $(cat)"; } >> "$FAKE_CURL_DIR/calls"
case "$*" in
  *ghcr.io/token*) printf '%s' "$FAKE_TOKEN_BODY"; exit "$FAKE_TOKEN_EXIT" ;;
  *ghcr.io/v2/*) printf '%s' "$FAKE_MANIFEST_STATUS" ;;
  *) exit 99 ;;
esac
`;

const workflowToken = "ghs_workflowtoken";
const registryToken = "registrytoken";

let dir: string;

beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), "is-published-"));
	writeFileSync(join(dir, "curl"), fakeCurl, { mode: 0o755 });
	writeFileSync(join(dir, "calls"), "");
});

interface Run {
	/** GHCR's HTTP status for the tag's manifest. */
	manifestStatus?: string;
	tokenBody?: string;
	tokenExit?: number;
}

/** Runs is-published.sh as the image workflow does. */
function isPublished({
	manifestStatus = "404",
	tokenBody = JSON.stringify({ token: registryToken }),
	tokenExit = 0,
}: Run) {
	const result = spawnSync(
		"bash",
		[isPublishedScript, "philfreshman/backyard-runner", "2.338.2-5"],
		{
			encoding: "utf8",
			env: {
				PATH: `${dir}:${process.env.PATH}`,
				GITHUB_TOKEN: workflowToken,
				FAKE_CURL_DIR: dir,
				FAKE_TOKEN_BODY: tokenBody,
				FAKE_TOKEN_EXIT: String(tokenExit),
				FAKE_MANIFEST_STATUS: manifestStatus,
			},
		},
	);
	return {
		status: result.status,
		stdout: result.stdout,
		log: result.stderr,
		calls: readFileSync(join(dir, "calls"), "utf8"),
	};
}

describe("is-published.sh", () => {
	test("answers false when GHCR does not know the tag (404)", () => {
		const run = isPublished({ manifestStatus: "404" });

		expect(run.status).toBe(0);
		expect(run.stdout).toBe("false\n");
	});

	test("answers true when GHCR has the tag (200)", () => {
		const run = isPublished({ manifestStatus: "200" });

		expect(run.status).toBe(0);
		expect(run.stdout).toBe("true\n");
	});

	test.each(["401", "403", "500", "000"])(
		"fails when GHCR answers the tag with %s, which says neither yes nor no",
		(manifestStatus) => {
			const run = isPublished({ manifestStatus });

			expect(run.status).not.toBe(0);
			expect(run.stdout).toBe("");
			expect(run.log).toContain(
				`GHCR answered ${manifestStatus} for philfreshman/backyard-runner:2.338.2-5`,
			);
		},
	);

	test.each<{ name: string; token: Run }>([
		{ name: "the token request fails", token: { tokenExit: 22 } },
		{
			name: "the token answer has no token",
			token: { tokenBody: '{"errors":[{"code":"DENIED"}]}' },
		},
		{ name: "the token answer is no JSON", token: { tokenBody: "<html>" } },
	])("fails without asking for the tag when $name", ({ token }) => {
		const run = isPublished({ manifestStatus: "404", ...token });

		expect(run.status).not.toBe(0);
		expect(run.stdout).toBe("");
		expect(run.calls).not.toContain("ghcr.io/v2/");
	});

	test("signs in with the workflow's token and keeps both tokens off the command line", () => {
		const run = isPublished({ manifestStatus: "200" });
		const lines = run.calls.split("\n");
		const args = lines.filter((line) => line.startsWith("args: "));
		const stdin = lines.filter((line) => line.startsWith("stdin: "));

		expect(args.join("\n")).not.toContain(workflowToken);
		expect(args.join("\n")).not.toContain(registryToken);
		expect(stdin[0]).toContain(workflowToken);
		expect(stdin[1]).toContain(`Authorization: Bearer ${registryToken}`);
	});
});
