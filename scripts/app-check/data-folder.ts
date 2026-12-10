import {
	existsSync,
	mkdtempSync,
	readFileSync,
	realpathSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { isAbsolute, join } from "node:path";
import { CheckFailed } from "./wait.ts";

/** A scratch data folder for one run of the app. */
export interface DataFolder {
	path: string;
	/** The control socket's path in it. */
	socket: string;
	/** Made by this run, so this run may remove it. */
	made: boolean;
}

/**
 * Marks a folder this check made, so `--data-folder` never runs the app on
 * a folder of the installed app, nor removes one.
 */
const MARKER = ".backyard-app-check";

/** macOS keeps a socket's path in 104 bytes, the last for the closing zero. */
const MAX_SOCKET_PATH_BYTES = 103;

/**
 * Makes a fresh data folder (mode 0700) in `parent`, with a `repos.json`
 * that lists no repo, so the app runs no job on the Mac. `/tmp` keeps the
 * socket's path short: about 50 bytes, where the user's temp folder takes
 * about 85 of the 103 macOS allows.
 */
export function makeDataFolder(parent = "/tmp"): DataFolder {
	const path = mkdtempSync(join(realpathSync(parent), "backyard-check-"));
	writeFileSync(join(path, MARKER), "Made by `bun run app:check`.\n");
	writeFileSync(join(path, "repos.json"), `${JSON.stringify({ repos: [] })}\n`);
	return { path, socket: socketIn(path), made: true };
}

/**
 * A folder an earlier run kept, so the app finds the runner downloaded and
 * starts fast. Refuses any other folder, and one whose `repos.json` lists a
 * repo, whose jobs would run on the Mac.
 */
export function reuseDataFolder(path: string): DataFolder {
	if (!isAbsolute(path)) {
		throw new CheckFailed(
			`--data-folder must be an absolute path, not ${path}`,
		);
	}
	if (!existsSync(join(path, MARKER))) {
		throw new CheckFailed(
			`${path} is not a folder that \`bun run app:check --keep\` made`,
		);
	}
	const repos = listedRepos(join(path, "repos.json"));
	if (repos.length > 0) {
		throw new CheckFailed(
			`${path}/repos.json lists ${repos.join(", ")}; the check runs only with no repo`,
		);
	}
	return { path, socket: socketIn(path), made: false };
}

/** Removes a folder this check made; leaves any other alone. */
export function removeDataFolder(folder: DataFolder): void {
	if (!folder.made || !existsSync(join(folder.path, MARKER))) return;
	rmSync(folder.path, { recursive: true, force: true });
}

function socketIn(folder: string): string {
	const socket = join(folder, "backyard.sock");
	const bytes = Buffer.byteLength(socket);
	if (bytes > MAX_SOCKET_PATH_BYTES) {
		throw new CheckFailed(
			`The control socket's path ${socket} is ${bytes} bytes long; macOS allows at most ${MAX_SOCKET_PATH_BYTES}`,
		);
	}
	return socket;
}

/** The repos `repos.json` lists; none when the file is missing. */
function listedRepos(file: string): string[] {
	if (!existsSync(file)) return [];
	const list = JSON.parse(readFileSync(file, "utf8")) as {
		repos?: Array<{ name?: string }>;
	};
	return (list.repos ?? []).map((repo) => repo.name ?? "?");
}
