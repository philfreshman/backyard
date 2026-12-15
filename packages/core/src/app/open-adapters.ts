import { statSync } from "node:fs";
import { homedir } from "node:os";
import { systemClock } from "../adapters/clock/clock.ts";
import { DockerEngine } from "../adapters/docker/docker.ts";
import { dockerodeApi } from "../adapters/docker/dockerode.ts";
import { GitHubReleases } from "../adapters/gates/github-releases.ts";
import { NodeFiles } from "../adapters/gates/node-files.ts";
import { NodeProcesses } from "../adapters/gates/node-processes.ts";
import { RunnerGates } from "../adapters/gates/runner-gates.ts";
import { OctokitGitHub } from "../adapters/github/octokit.ts";
import type { KeepAwake } from "../adapters/keep-awake/keep-awake.ts";
import type { LoginItem } from "../adapters/login-item/login-item.ts";
import { openHistory } from "../adapters/storage/history.ts";
import { jobFolders } from "../adapters/storage/job-folders.ts";
import { jobLogs } from "../adapters/storage/job-logs.ts";
import { reposFile, settingsFile } from "../adapters/storage/json-file.ts";
import {
	type Encryption,
	encryptedTokens,
	type Tokens,
} from "../adapters/storage/tokens.ts";
import type { CoreAdapters } from "./core.ts";
import { dockerConnection } from "./docker-connection.ts";

export interface OpenAdaptersOptions {
	/** The app's data folder, such as `~/Library/Application Support/backyard`. */
	dataFolder: string;
	/** Encrypts the GitHub tokens: Electron's `safeStorage` in the desktop app. */
	encryption: Encryption;
	/** Start at login: the app's login item, which Electron reaches. */
	loginItem: LoginItem;
	/** Keeps the Mac awake while there is work: Electron's `powerSaveBlocker`. */
	keepAwake: KeepAwake;
	/** Asks the app to quit: Electron's `app.quit`. */
	quitApp: () => void;
}

/**
 * The real adapters, on the Mac's files, processes, Docker and GitHub, with
 * everything they keep in the data folder (see "Storage" in
 * docs/storage.md).
 */
export function openAdapters(options: OpenAdaptersOptions): CoreAdapters {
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
		engine: new DockerEngine({
			docker: dockerodeApi(dockerConnection(process.env, homedir(), isSocket)),
		}),
		history: openHistory(dataFolder),
		jobLogs: jobLogs(dataFolder),
		jobFolders: jobFolders(dataFolder),
		clock: systemClock,
		loginItem: options.loginItem,
		keepAwake: options.keepAwake,
		quitApp: options.quitApp,
	};
}

/** Whether a path, or the file a link at it points to, is a socket. */
function isSocket(path: string): boolean {
	try {
		return statSync(path).isSocket();
	} catch {
		return false;
	}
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
