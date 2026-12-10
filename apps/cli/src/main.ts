// The `backyard` command (see "Structure" in docs/app.md): a
// thin client of the running app's control socket. The logic is in
// `cli.ts`, where tests can reach it; this file hands it the process's
// parts and finds the socket the way the app finds its data folder.
import { homedir } from "node:os";
import { join } from "node:path";
import { dataFolder, socketPath } from "@backyard/core";
import { runCli } from "./cli.ts";

try {
	const appData = join(homedir(), "Library", "Application Support");
	process.exitCode = await runCli(process.argv.slice(2), {
		socket: socketPath(dataFolder(process.env, appData)),
		stdin: process.stdin,
		stdout: process.stdout,
		stderr: process.stderr,
	});
} catch (error) {
	console.error((error as Error).message);
	process.exitCode = 1;
}
