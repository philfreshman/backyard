import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { beforeEach, describe, expect, test } from "vite-plus/test";

const imageTagScript = fileURLToPath(
	new URL("../image-tag.sh", import.meta.url),
);

let repo: string;

/** Runs git in the test repo and fails the test when git fails. */
function git(...args: string[]): string {
	const result = spawnSync("git", args, { cwd: repo, encoding: "utf8" });
	if (result.status !== 0) {
		throw new Error(`git ${args.join(" ")} failed: ${result.stderr}`);
	}
	return result.stdout;
}

/** Writes a file in the test repo and commits it on the current branch. */
function commitFile(path: string, content: string): void {
	mkdirSync(join(repo, path, ".."), { recursive: true });
	writeFileSync(join(repo, path), content);
	git("add", path);
	git("commit", "--quiet", "-m", `change ${path}`);
}

/** A Dockerfile whose base image version is `baseVersion`. */
function dockerfile(baseVersion: string, toolVersion = "1.0.0"): string {
	return [
		"# renovate: datasource=github-releases depName=actions/runner",
		`ARG RUNNER_VERSION=${baseVersion}`,
		"FROM ghcr.io/actions/actions-runner:${RUNNER_VERSION}",
		"# renovate: datasource=node-version depName=node",
		`ARG NODE_VERSION=${toolVersion}`,
		"",
	].join("\n");
}

/** Runs image-tag.sh in the test repo as the image workflow does. */
function imageTag(image: string) {
	const result = spawnSync("bash", [imageTagScript, image], {
		cwd: repo,
		encoding: "utf8",
	});
	return { status: result.status, stdout: result.stdout, log: result.stderr };
}

beforeEach(() => {
	repo = mkdtempSync(join(tmpdir(), "image-tag-"));
	git("init", "--quiet", "--initial-branch=development");
	git("config", "user.name", "Test");
	git("config", "user.email", "test@example.com");
	git("config", "commit.gpgsign", "false");
});

describe("image-tag.sh", () => {
	test("tags the image with its base version and the number of commits that changed its folder", () => {
		commitFile("images/runner/Dockerfile", dockerfile("2.338.2"));
		commitFile("images/runner/README.md", "# Job image\n");

		const run = imageTag("runner");

		expect(run.status).toBe(0);
		expect(run.stdout).toBe("2.338.2-2\n");
	});

	test("counts a merged pull request once, and commits outside the folder not at all", () => {
		commitFile("images/runner/Dockerfile", dockerfile("2.338.2"));
		commitFile("docs/overview.md", "# Overview\n");
		git("switch", "--quiet", "-c", "feat/node");
		commitFile("images/runner/Dockerfile", dockerfile("2.338.2", "1.1.0"));
		commitFile("images/runner/README.md", "# Job image\n");
		git("switch", "--quiet", "development");
		git("merge", "--quiet", "--no-ff", "-m", "Merge feat/node", "feat/node");

		const run = imageTag("runner");

		expect(run.status).toBe(0);
		expect(run.stdout).toBe("2.338.2-2\n");
	});

	test("starts the new base version from the same count", () => {
		commitFile("images/runner/Dockerfile", dockerfile("2.338.2"));
		commitFile("images/runner/Dockerfile", dockerfile("2.339.0"));

		expect(imageTag("runner").stdout).toBe("2.339.0-2\n");
	});

	test.each<{ name: string; content: string }>([
		{
			name: "the base image's version is written into FROM",
			content: [
				"FROM docker:29.1.3-dind-rootless",
				"ARG TOOL_VERSION=1.0.0",
				"",
			].join("\n"),
		},
		{
			name: "the base image's version is not plain numbers and dots",
			content: dockerfile('"2.338.2"'),
		},
		{
			name: "two versions come before FROM",
			content: [
				"ARG RUNNER_VERSION=2.338.2",
				"ARG NODE_VERSION=26.13.1",
				"FROM ghcr.io/actions/actions-runner:${RUNNER_VERSION}",
				"",
			].join("\n"),
		},
	])("fails when $name", ({ content }) => {
		commitFile("images/runner/Dockerfile", content);

		const run = imageTag("runner");

		expect(run.status).not.toBe(0);
		expect(run.stdout).toBe("");
		expect(run.log).toContain(
			"needs exactly one ARG <NAME>_VERSION=<version> before its first FROM",
		);
	});

	test("fails in a shallow clone, whose count would be too low", () => {
		commitFile("images/runner/Dockerfile", dockerfile("2.338.2"));
		commitFile("images/runner/README.md", "# Job image\n");
		const origin = repo;
		repo = mkdtempSync(join(tmpdir(), "image-tag-shallow-"));
		git("clone", "--quiet", "--depth=1", `file://${origin}`, ".");

		const run = imageTag("runner");

		expect(run.status).not.toBe(0);
		expect(run.stdout).toBe("");
		expect(run.log).toContain("needs the full history");
	});

	test("fails when the image has no Dockerfile", () => {
		commitFile("images/runner/README.md", "# Job image\n");

		const run = imageTag("runner");

		expect(run.status).not.toBe(0);
		expect(run.stdout).toBe("");
	});
});
