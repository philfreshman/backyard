import { createWriteStream } from "node:fs";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import type { ReadableStream } from "node:stream/web";
import { GateError } from "./gates.ts";
import type { RunnerReleases } from "./releases.ts";

export interface GitHubReleasesOptions {
	/** Replaces `fetch`, for tests. */
	fetch?: typeof fetch;
}

/** The package the gates run: GitHub's runner for macOS on Apple silicon. */
const PLATFORM = "osx-arm64";

/**
 * The runner program from the releases of `actions/runner`, a public repo,
 * so it needs no token: the release notes come from GitHub's API without
 * one, and the package from the release's download link.
 */
export class GitHubReleases implements RunnerReleases {
	readonly #fetch: typeof fetch;

	constructor(options: GitHubReleasesOptions = {}) {
		this.#fetch = options.fetch ?? fetch;
	}

	async sha256(version: string): Promise<string> {
		const tag = releaseTag(version);
		const response = await this.#get(
			`https://api.github.com/repos/actions/runner/releases/tags/${tag}`,
			`Reading the release notes of actions/runner ${tag}`,
			{ accept: "application/vnd.github+json" },
		);
		const { body } = (await response.json()) as { body?: string | null };
		const marker = `<!-- BEGIN SHA ${PLATFORM} -->([0-9a-f]{64})<!-- END SHA ${PLATFORM} -->`;
		const sha = body?.match(new RegExp(marker))?.[1];
		if (!sha) {
			throw new GateError(
				`The release notes of actions/runner ${tag} give no SHA-256 for ${PLATFORM}`,
			);
		}
		return sha;
	}

	async download(version: string, file: string): Promise<void> {
		const tag = releaseTag(version);
		const name = `actions-runner-${PLATFORM}-${version}.tar.gz`;
		const response = await this.#get(
			`https://github.com/actions/runner/releases/download/${tag}/${name}`,
			`Downloading ${name}`,
		);
		if (!response.body) throw new GateError(`Downloading ${name}: no content`);
		await pipeline(
			Readable.fromWeb(response.body as ReadableStream),
			createWriteStream(file),
		);
	}

	/** A GET that throws a `GateError` naming `what` unless GitHub answers 2xx. */
	async #get(
		url: string,
		what: string,
		headers: Record<string, string> = {},
	): Promise<Response> {
		const response = await this.#fetch(url, { headers }).catch(
			(error: Error) => {
				throw new GateError(`${what}: ${error.message}`);
			},
		);
		if (!response.ok) throw new GateError(`${what}: HTTP ${response.status}`);
		return response;
	}
}

/** The release's tag, such as `v2.338.2`, for a version like `2.338.2`. */
function releaseTag(version: string): string {
	if (!/^\d+\.\d+\.\d+$/.test(version)) {
		throw new GateError(`${version} is not a runner version`);
	}
	return `v${version}`;
}
