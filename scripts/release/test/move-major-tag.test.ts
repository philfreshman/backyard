import { spawnSync } from "node:child_process";
import { chmodSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { beforeEach, describe, expect, test } from "vite-plus/test";

const moveMajorTagScript = fileURLToPath(
	new URL("../move-major-tag.sh", import.meta.url),
);

/**
 * Stands in for gh on the PATH: writes each call's arguments as one line to
 * `calls`. A lookup of matching tags prints FAKE_GH_REFS and exits with
 * FAKE_GH_LOOKUP_EXIT; every other call exits with FAKE_GH_WRITE_EXIT.
 */
const fakeGh = `#!/usr/bin/env bash
echo "$*" >> "$FAKE_GH_DIR/calls"
case "$*" in
  *matching-refs*) printf '%s' "$FAKE_GH_REFS"; exit "$FAKE_GH_LOOKUP_EXIT" ;;
  *) exit "$FAKE_GH_WRITE_EXIT" ;;
esac
`;

const repo = "philfreshman/backyard";
const sha = "0123456789abcdef0123456789abcdef01234567";

let dir: string;

beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), "move-major-tag-"));
	writeFileSync(join(dir, "gh"), fakeGh);
	chmodSync(join(dir, "gh"), 0o755);
	writeFileSync(join(dir, "calls"), "");
});

interface Run {
	/** The tag semantic-release just pushed. */
	releaseTag: string;
	/** The tags GitHub lists for the major tag's name (a prefix match). */
	existingTags?: string[];
	/** GitHub's raw answer to that lookup, instead of `existingTags`. */
	lookupBody?: string;
	lookupExit?: number;
	writeExit?: number;
}

/** GitHub's answer to GET /repos/{repo}/git/matching-refs/tags/{name}. */
function matchingRefs(tags: string[]): string {
	return JSON.stringify(
		tags.map((tag) => ({
			ref: `refs/tags/${tag}`,
			object: { sha: "f".repeat(40), type: "commit" },
		})),
	);
}

/** Runs move-major-tag.sh as release.yml does. */
function moveMajorTag({
	releaseTag,
	existingTags = [],
	lookupBody = matchingRefs(existingTags),
	lookupExit = 0,
	writeExit = 0,
}: Run) {
	const result = spawnSync("bash", [moveMajorTagScript], {
		encoding: "utf8",
		env: {
			PATH: `${dir}:${process.env.PATH}`,
			RELEASE_TAG: releaseTag,
			RELEASE_SHA: sha,
			GITHUB_REPOSITORY: repo,
			FAKE_GH_DIR: dir,
			FAKE_GH_REFS: lookupBody,
			FAKE_GH_LOOKUP_EXIT: String(lookupExit),
			FAKE_GH_WRITE_EXIT: String(writeExit),
		},
	});
	return {
		status: result.status,
		calls: readFileSync(join(dir, "calls"), "utf8").split("\n").slice(0, -1),
		log: result.stdout + result.stderr,
	};
}

describe("move-major-tag.sh", () => {
	test("creates v0 at the first release, v0.1.0, next to the v0.0.0 starting tag", () => {
		const run = moveMajorTag({
			releaseTag: "v0.1.0",
			existingTags: ["v0.0.0", "v0.1.0"],
		});

		expect(run.status).toBe(0);
		expect(run.calls).toEqual([
			`api repos/${repo}/git/matching-refs/tags/v0`,
			`api --method POST repos/${repo}/git/refs -f ref=refs/tags/v0 -f sha=${sha}`,
		]);
		expect(run.log).toBe(`Created v0 at v0.1.0 (${sha}).\n`);
	});

	test("moves v1 to a later release of the same major, such as a fix", () => {
		const run = moveMajorTag({
			releaseTag: "v1.0.1",
			existingTags: ["v1", "v1.0.0"],
		});

		expect(run.status).toBe(0);
		expect(run.calls).toEqual([
			`api repos/${repo}/git/matching-refs/tags/v1`,
			`api --method PATCH repos/${repo}/git/refs/tags/v1 -f sha=${sha} -F force=true`,
		]);
		expect(run.log).toBe(`Moved v1 to v1.0.1 (${sha}).\n`);
	});

	test("creates v2 at a breaking release and leaves v1 alone", () => {
		const run = moveMajorTag({ releaseTag: "v2.0.0" });

		expect(run.status).toBe(0);
		expect(run.calls).toEqual([
			`api repos/${repo}/git/matching-refs/tags/v2`,
			`api --method POST repos/${repo}/git/refs -f ref=refs/tags/v2 -f sha=${sha}`,
		]);
	});

	test("creates v1 when GitHub lists only tags that start with v1, such as v10", () => {
		const run = moveMajorTag({
			releaseTag: "v1.0.0",
			existingTags: ["v10", "v1.0.0"],
		});

		expect(run.status).toBe(0);
		expect(run.calls.at(-1)).toBe(
			`api --method POST repos/${repo}/git/refs -f ref=refs/tags/v1 -f sha=${sha}`,
		);
	});

	test.each(["v1.2.3-beta.1", "1.2.3", "v1.2", ""])(
		"fails without touching a tag when the release tag is %j, not vX.Y.Z",
		(releaseTag) => {
			const run = moveMajorTag({ releaseTag, existingTags: ["v1"] });

			expect(run.status).not.toBe(0);
			expect(run.calls).toEqual([]);
			expect(run.log).toContain("is not vX.Y.Z, so no major tag moves");
		},
	);

	test.each<{ name: string; lookup: Partial<Run> }>([
		{ name: "GitHub's lookup fails", lookup: { lookupExit: 1 } },
		{
			name: "GitHub answers something other than a list of tags",
			lookup: { lookupBody: '{"message":"Bad credentials"}' },
		},
		{ name: "GitHub answers no JSON", lookup: { lookupBody: "<html>" } },
	])("fails without writing a tag when $name", ({ lookup }) => {
		const run = moveMajorTag({ releaseTag: "v1.0.1", ...lookup });

		expect(run.status).not.toBe(0);
		expect(run.calls).toEqual([`api repos/${repo}/git/matching-refs/tags/v1`]);
	});

	test("fails when GitHub refuses to write the tag", () => {
		const run = moveMajorTag({
			releaseTag: "v1.0.1",
			existingTags: ["v1"],
			writeExit: 1,
		});

		expect(run.status).not.toBe(0);
		expect(run.calls.at(-1)).toBe(
			`api --method PATCH repos/${repo}/git/refs/tags/v1 -f sha=${sha} -F force=true`,
		);
		expect(run.log).not.toContain("Moved v1");
	});
});
