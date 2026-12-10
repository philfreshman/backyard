// `bun run app:check`: runs the desktop app from source on a scratch data
// folder, talks to it over its control socket, quits it with SIGTERM and
// checks that it cleaned up. See "Commands" in CLAUDE.md.
import { resolve } from "node:path";
import { parseArgs } from "node:util";
import { checkApp, messageOf } from "./check.ts";
import { CheckFailed, Interrupted } from "./wait.ts";

const USAGE = `Usage: bun run app:check [--keep] [--data-folder <path>]

  --keep                Keep the new data folder, so a second run can reuse it
  --data-folder <path>  Reuse a folder an earlier run kept: core starts fast,
                        as the runner is downloaded already`;

/** Exit code after Ctrl+C, as a shell reports a SIGINT. */
const INTERRUPTED_EXIT = 130;

async function main(): Promise<number> {
	const options = readOptions();
	if (!options) {
		console.log(USAGE);
		return 2;
	}
	const interrupt = new AbortController();
	for (const name of ["SIGINT", "SIGTERM", "SIGHUP"] as const) {
		process.on(name, () => {
			if (!interrupt.signal.aborted) {
				console.log(`\n${name}: stopping the check and cleaning up`);
			}
			interrupt.abort();
		});
	}
	try {
		await checkApp({
			repoRoot: resolve(import.meta.dirname, "../.."),
			reuse: options.dataFolder,
			keep: options.keep,
			signal: interrupt.signal,
			print: (line) => console.log(line),
		});
		console.log("App check passed.");
		return 0;
	} catch (error) {
		return reportFailure(error);
	}
}

function reportFailure(error: unknown): number {
	if (error instanceof Interrupted) {
		console.log("App check interrupted.");
		return INTERRUPTED_EXIT;
	}
	console.log(`App check failed: ${messageOf(error)}`);
	// A failure the check did not foresee: where it came from helps.
	if (!(error instanceof CheckFailed)) console.log(error);
	return 1;
}

/** The command line's options, or `undefined` when it is not understood. */
function readOptions(): { keep: boolean; dataFolder?: string } | undefined {
	try {
		const { values } = parseArgs({
			options: {
				keep: { type: "boolean", default: false },
				"data-folder": { type: "string" },
				help: { type: "boolean", default: false },
			},
		});
		if (values.help) return undefined;
		return { keep: values.keep, dataFolder: values["data-folder"] };
	} catch (error) {
		console.log(messageOf(error));
		return undefined;
	}
}

process.exitCode = await main();
