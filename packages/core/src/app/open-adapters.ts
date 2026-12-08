import { DockerEngine } from "../adapters/docker/docker.ts";
import { dockerodeApi } from "../adapters/docker/dockerode.ts";
import type { ContainerEngine } from "../adapters/docker/engine.ts";
import { GitHubReleases } from "../adapters/gates/github-releases.ts";
import { NodeFiles } from "../adapters/gates/node-files.ts";
import { NodeProcesses } from "../adapters/gates/node-processes.ts";
import { RunnerGates } from "../adapters/gates/runner-gates.ts";
import type { GitHub } from "../adapters/github/github.ts";
import { OctokitGitHub } from "../adapters/github/octokit.ts";
import { type History, openHistory } from "../adapters/storage/history.ts";
import { type JobLogs, jobLogs } from "../adapters/storage/job-logs.ts";
import { reposFile, settingsFile } from "../adapters/storage/json-file.ts";
import {
	type Encryption,
	encryptedTokens,
	type Tokens,
} from "../adapters/storage/tokens.ts";
import type { CoreAdapters } from "./core.ts";

/** Every adapter of the app, as `openAdapters` builds them. */
export interface Adapters extends CoreAdapters {
	tokens: Tokens;
	github: GitHub;
	engine: ContainerEngine;
	history: History;
	jobLogs: JobLogs;
}

export interface OpenAdaptersOptions {
	/** The app's data folder, such as `~/Library/Application Support/backyard`. */
	dataFolder: string;
	/** Encrypts the GitHub tokens: Electron's `safeStorage` in the desktop app. */
	encryption: Encryption;
}

/**
 * The real adapters, on the Mac's files, processes, Docker and GitHub, with
 * everything they keep in the data folder (see "Storage" in
 * docs/overview.md).
 */
export function openAdapters(options: OpenAdaptersOptions): Adapters {
	const { dataFolder } = options;
	const files = new NodeFiles();
	const tokens = encryptedTokens(dataFolder, files, options.encryption);
	const github = new OctokitGitHub({ token: () => appToken(tokens) });
	return {
		settings: settingsFile(dataFolder, files),
		repos: reposFile(dataFolder, files),
		tokens,
		github,
		gates: new RunnerGates({
			dataFolder,
			github,
			files,
			// Runs the watchdogs with the app's own executable as Node.
			processes: new NodeProcesses(),
			releases: new GitHubReleases(),
		}),
		// dockerode's default: `DOCKER_HOST`, else the socket in `/var/run`
		// or `~/.docker/run`, where OrbStack and Docker Desktop serve Docker.
		engine: new DockerEngine({ docker: dockerodeApi({}) }),
		history: openHistory(dataFolder),
		jobLogs: jobLogs(dataFolder),
	};
}

/** The app's GitHub token, read before each call so a new one counts at once. */
async function appToken(tokens: Tokens): Promise<string> {
	const token = await tokens.get("app");
	if (token === undefined) {
		throw new Error(
			"No GitHub token is set: Backyard needs one to call GitHub",
		);
	}
	return token;
}
