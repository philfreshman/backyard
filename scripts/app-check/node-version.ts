import { execFileSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { CheckFailed } from "./wait.ts";

/** The `PATH` the app runs with, and the Node folder put first on it, if any. */
export interface NodePath {
	PATH: string;
	switchedTo?: string;
}

/**
 * The `PATH` for `bun run app:dev`: the check's own when its Node has the
 * major in `.nvmrc` (the Node inside Electron), else with nvm's newest
 * install of that major first, as the pre-commit hook does. On Node 18,
 * Electron's install script stops with ERR_REQUIRE_ESM before the app
 * starts. Fails when nvm has no such Node.
 */
export function nodePathFor(
	repoRoot: string,
	env: NodeJS.ProcessEnv,
): NodePath {
	const needed = neededMajor(repoRoot);
	const PATH = env.PATH ?? "";
	const current = nodeVersion(env);
	if (current?.startsWith(`v${needed}.`)) return { PATH };
	const bin = nvmNodeBin(needed, env);
	if (bin) return { PATH: `${bin}:${PATH}`, switchedTo: bin };
	throw new CheckFailed(
		`The app needs Node ${needed} (see .nvmrc), but this shell runs ${current ?? "no Node"} and nvm has no Node ${needed}. Install it with \`nvm install\`.`,
	);
}

/** The major of the Node in `.nvmrc`, such as `24`. */
function neededMajor(repoRoot: string): string {
	const pinned = readFileSync(join(repoRoot, ".nvmrc"), "utf8").trim();
	return pinned.replace(/^v/, "").split(".")[0] ?? pinned;
}

/** What `node --version` answers on the check's `PATH`, such as `v18.20.8`. */
function nodeVersion(env: NodeJS.ProcessEnv): string | undefined {
	try {
		return execFileSync("node", ["--version"], {
			env,
			encoding: "utf8",
		}).trim();
	} catch {
		return undefined;
	}
}

/** The `bin` folder of nvm's newest Node with major `major`. */
function nvmNodeBin(major: string, env: NodeJS.ProcessEnv): string | undefined {
	const nvm = env.NVM_DIR ?? join(homedir(), ".nvm");
	const versions = join(nvm, "versions", "node");
	const folders = existsSync(versions) ? readdirSync(versions) : [];
	const folder = pickNodeFolder(major, folders);
	if (!folder) return undefined;
	const bin = join(versions, folder, "bin");
	return existsSync(join(bin, "node")) ? bin : undefined;
}

/**
 * The newest of nvm's Node folders (`v24.11.1` and the like) whose major is
 * `major`, or `undefined` when nvm has none.
 */
export function pickNodeFolder(
	major: string,
	folders: readonly string[],
): string | undefined {
	return folders
		.map((folder) => ({ folder, version: versionOf(folder) }))
		.filter(({ version }) => version?.[0] === Number(major))
		.sort((a, b) => compareVersions(b.version ?? [], a.version ?? []))[0]
		?.folder;
}

/** `[24, 11, 1]` for `v24.11.1`; `undefined` for any other name. */
function versionOf(folder: string): number[] | undefined {
	const match = /^v(\d+)\.(\d+)\.(\d+)$/.exec(folder);
	return match?.slice(1).map(Number);
}

function compareVersions(a: number[], b: number[]): number {
	for (const [index, part] of a.entries()) {
		const difference = part - (b[index] ?? 0);
		if (difference !== 0) return difference;
	}
	return 0;
}
