import { parseArgs } from "node:util";
import type { CallRequest, ErrorCode, ReadResult } from "@backyard/core";
import { ask } from "./control.ts";
import { type Input, readSecret } from "./secret.ts";
import { formatStatus } from "./status.ts";

/** Where the CLI prints. */
interface Output {
	write(text: string): unknown;
}

/** What the CLI reads from and writes to, and the app it talks to. */
export interface CliIo {
	/** The app's control socket. */
	socket: string;
	stdin: Input;
	stdout: Output;
	stderr: Output;
	/**
	 * How long the app has to answer a question (`status`, `list-jobs`) and
	 * a change, which may wait for GitHub or a runner's download.
	 */
	answerLimitMs?: { query: number; change: number };
}

const ANSWER_LIMIT_MS = { query: 10_000, change: 5 * 60_000 };

/** The messages that only ask, so the app answers them at once. */
const QUERIES = new Set<CallRequest["type"]>(["status", "list-jobs"]);

/** A failure the CLI explains in one message, and exits 1 for. */
class Failure extends Error {
	/** The app's error code, when the app refused. */
	readonly code: ErrorCode | undefined;

	constructor(message: string, code?: ErrorCode) {
		super(message);
		this.code = code;
	}
}

/** Wrong arguments: the CLI shows the command's usage and exits 2. */
class UsageError extends Error {}

/** What a command gets: its arguments, and the CLI's means. */
interface Context extends CliIo {
	/** The command's arguments, without its options. */
	positionals: string[];
	/** The options given, by name. */
	flags: Record<string, boolean>;
	/** Sends a message to the app and answers its result, or throws why not. */
	call: <Request extends CallRequest>(
		request: Request,
	) => Promise<ReadResult<Request["type"]>>;
}

interface Command {
	/** Its arguments and options, as the usage shows them. */
	usage: string;
	/** What it does, in a line. */
	summary: string;
	/** How many arguments it takes. */
	positionals: { min: number; max: number };
	/** The options it takes, each a switch. */
	flags?: string[];
	run(context: Context): Promise<void>;
}

const APP_TOKEN_QUESTION =
	"The app's GitHub token, a fine-grained token with Actions, Administration and Secrets (read and write) and Metadata on the repos Backyard serves: ";

const RUNNER_STATUS_TOKEN_QUESTION =
	"RUNNER_STATUS_TOKEN, a fine-grained token with Administration (read) and Metadata on the repos Backyard serves: ";

const commands: Record<string, Command> = {
	status: {
		usage: "status",
		summary: "Show core, Docker, the jobs, the capacity and each repo's gate",
		positionals: { min: 0, max: 0 },
		async run({ call, stdout }) {
			const status = await call({ type: "status" });
			const jobs = await call({ type: "list-jobs" });
			stdout.write(formatStatus(status, jobs));
		},
	},
	"add-repo": {
		usage: "add-repo owner/name [--docker-access]",
		summary:
			"Serve a repo: set its RUNNER_STATUS_TOKEN secret and register its gate",
		positionals: { min: 1, max: 1 },
		flags: ["docker-access"],
		async run(context) {
			const { positionals, flags, stdout } = context;
			const request = {
				type: "add-repo",
				repo: positionals[0] ?? "",
				dockerAccess: flags["docker-access"] ?? false,
			} as const;
			const added = await context.call(request).catch(async (error) => {
				if (!(error instanceof Failure)) throw error;
				if (error.code !== "no-runner-status-token") throw error;
				await setToken(context, "runnerStatus", RUNNER_STATUS_TOKEN_QUESTION);
				return context.call(request);
			});
			stdout.write(
				`Added ${added.name}: its RUNNER_STATUS_TOKEN secret is set and its gate registered.\n`,
			);
		},
	},
	"remove-repo": {
		usage: "remove-repo owner/name",
		summary: "Stop serving a repo: remove its gate; its running jobs finish",
		positionals: { min: 1, max: 1 },
		async run({ call, positionals: [repo = ""], stdout }) {
			await call({ type: "remove-repo", repo });
			stdout.write(
				`Removed ${repo}: its gate is gone. Its running jobs finish.\n`,
			);
		},
	},
	pause: {
		usage: "pause [owner/name]",
		summary: "Send a repo's jobs, or without one every job, to GitHub",
		positionals: { min: 0, max: 1 },
		async run({ call, positionals: [repo], stdout }) {
			await call(repo ? { type: "pause", repo } : { type: "pause" });
			stdout.write(
				repo
					? `Paused ${repo}: its jobs go to GitHub.\n`
					: "Paused Backyard until you resume it or the app restarts: every job goes to GitHub.\n",
			);
		},
	},
	resume: {
		usage: "resume [owner/name]",
		summary: "Undo pause",
		positionals: { min: 0, max: 1 },
		async run({ call, positionals: [repo], stdout }) {
			await call(repo ? { type: "resume", repo } : { type: "resume" });
			stdout.write(`Resumed ${repo ?? "Backyard"}.\n`);
		},
	},
	"docker-access": {
		usage: "docker-access owner/name on|off",
		summary: "Give a repo's jobs their own Docker, or take it away",
		positionals: { min: 2, max: 2 },
		async run({ call, positionals: [repo = "", turn], stdout }) {
			if (turn !== "on" && turn !== "off") {
				throw new UsageError("Say on or off.");
			}
			const dockerAccess = turn === "on";
			await call({ type: "set-docker-access", repo, dockerAccess });
			stdout.write(
				dockerAccess
					? `Turned on Docker access for ${repo}: its jobs from now on get their own Docker, which runs any image and any code with the repo's secrets.\n`
					: `Turned off Docker access for ${repo}: its jobs from now on get no Docker.\n`,
			);
		},
	},
	token: {
		usage: "token set [runner-status]",
		summary:
			"Store the app's GitHub token, or the RUNNER_STATUS_TOKEN value for every repo",
		positionals: { min: 1, max: 2 },
		async run(context) {
			const [action, which] = context.positionals;
			if (action !== "set") throw new UsageError("Unknown command.");
			if (which !== undefined && which !== "runner-status") {
				throw new UsageError(
					"A token is never an argument: it would stay in your shell history. Type it when asked, or pipe it in: … | backyard token set",
				);
			}
			if (which === "runner-status") {
				await setToken(context, "runnerStatus", RUNNER_STATUS_TOKEN_QUESTION);
				context.stdout.write(
					"Stored the RUNNER_STATUS_TOKEN value and set it in every repo.\n",
				);
				return;
			}
			await setToken(context, "app", APP_TOKEN_QUESTION);
			context.stdout.write("Stored the app's GitHub token.\n");
		},
	},
	quit: {
		usage: "quit",
		summary:
			"Quit the app, as its Quit menu item does: draining first when that is on",
		positionals: { min: 0, max: 0 },
		async run({ call, stdout }) {
			await call({ type: "quit" });
			stdout.write(
				"Backyard is quitting. With drain on quit on, it first sends the jobs waiting for the Mac to GitHub.\n",
			);
		},
	},
};

/** Every command, its usage and what it does: `backyard help`. */
function help(): string {
	const lines = Object.values(commands).map(
		({ usage, summary }) => `  backyard ${usage.padEnd(38)}  ${summary}`,
	);
	return [
		"Usage: backyard <command>",
		"",
		...lines,
		"",
		"A token is typed at a prompt that does not show it, or piped in on stdin; never given as an argument.",
		"",
	].join("\n");
}

/** Reads a token the way `readSecret` does and hands it to the app. */
async function setToken(
	{ call, stdin, stderr }: Context,
	name: "app" | "runnerStatus",
	question: string,
): Promise<void> {
	const token = await readSecret(stdin, stderr, question);
	if (!token) throw new Failure("No token given.");
	const { failedRepos } = await call({ type: "set-token", name, token });
	if (failedRepos.length === 0) return;
	throw new Failure(
		[
			"Stored the token, but could not set the RUNNER_STATUS_TOKEN secret of:",
			...failedRepos.map(({ repo, message }) => `  ${repo}: ${message}`),
		].join("\n"),
	);
}

const HELP = new Set(["help", "--help", "-h"]);

/** Runs the `backyard` command with `args`, and answers its exit code. */
export async function runCli(args: string[], io: CliIo): Promise<number> {
	const [name = "", ...rest] = args;
	if (HELP.has(name)) {
		io.stdout.write(help());
		return 0;
	}
	const command = Object.hasOwn(commands, name) ? commands[name] : undefined;
	if (!command) {
		io.stderr.write(`${name ? "Unknown command.\n" : ""}${help()}`);
		return 2;
	}
	try {
		await command.run({
			...io,
			...readArgs(command, rest),
			call: (request) => {
				const limits = io.answerLimitMs ?? ANSWER_LIMIT_MS;
				const limitMs = QUERIES.has(request.type)
					? limits.query
					: limits.change;
				return call(io.socket, request, limitMs);
			},
		});
		return 0;
	} catch (error) {
		if (error instanceof UsageError) {
			io.stderr.write(`${error.message}\nUsage: backyard ${command.usage}\n`);
			return 2;
		}
		if (!(error instanceof Failure)) throw error;
		io.stderr.write(`${error.message}\n`);
		return 1;
	}
}

/**
 * The command's arguments and options. An error never repeats an argument:
 * one given by mistake may be a token.
 */
function readArgs(
	command: Command,
	args: string[],
): Pick<Context, "positionals" | "flags"> {
	const options = Object.fromEntries(
		(command.flags ?? []).map((flag) => [flag, { type: "boolean" as const }]),
	);
	let parsed: ReturnType<typeof parseArgs>;
	try {
		parsed = parseArgs({ args, options, allowPositionals: true, strict: true });
	} catch {
		throw new UsageError("Unknown option.");
	}
	const { min, max } = command.positionals;
	if (parsed.positionals.length < min) {
		throw new UsageError("Missing argument.");
	}
	if (parsed.positionals.length > max) {
		throw new UsageError("Too many arguments.");
	}
	return {
		positionals: parsed.positionals,
		flags: parsed.values as Record<string, boolean>,
	};
}

/**
 * Sends `request` to the app and answers its result. Whatever goes wrong on
 * the way, the app not running included, is a `Failure` the CLI explains.
 */
async function call<Request extends CallRequest>(
	socket: string,
	request: Request,
	limitMs: number,
): Promise<ReadResult<Request["type"]>> {
	const answer = await ask(socket, request, limitMs).catch((error: Error) => {
		throw new Failure(error.message);
	});
	if (answer === undefined) {
		throw new Failure(
			`Backyard is not running: nobody answers on ${socket}. Start the app, then try again.`,
		);
	}
	if (!answer.ok) throw new Failure(answer.error.message, answer.error.code);
	return answer.result;
}
