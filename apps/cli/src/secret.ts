/** A stdin that may be a terminal, as `process.stdin` is. */
export type Input = NodeJS.ReadableStream & {
	isTTY?: boolean;
	setRawMode?(raw: boolean): unknown;
};

/** Where a prompt goes: stderr, so stdout stays for the command's output. */
interface Output {
	write(text: string): unknown;
}

const ENTER = new Set(["\r", "\n"]);
const CTRL_C = "\u0003";
const CTRL_D = "\u0004";
const BACKSPACE = new Set(["\u007f", "\b"]);

/**
 * Reads a secret: typed at a prompt that does not show it, or the first
 * line of stdin when stdin is not a terminal (`… | backyard token set`).
 * Never an argument, which would stay in the shell's history. Answers
 * `undefined` when it gets none, or when Ctrl+C cancels the prompt.
 */
export async function readSecret(
	stdin: Input,
	prompt: Output,
	question: string,
): Promise<string | undefined> {
	const secret =
		stdin.isTTY && stdin.setRawMode
			? await askHidden(stdin, prompt, question)
			: await readFirstLine(stdin);
	return secret || undefined;
}

/**
 * The first line of `stdin`, read only up to its end: a pipe that stays
 * open after it, or never ends, does not hold the CLI.
 */
async function readFirstLine(stdin: Input): Promise<string> {
	let text = "";
	for await (const chunk of stdin) {
		text += String(chunk);
		if (text.includes("\n")) break;
	}
	return (text.split(/\r?\n/, 1)[0] ?? "").trim();
}

/** Asks `question` and reads the answer key by key, without echoing it. */
function askHidden(
	stdin: Input,
	prompt: Output,
	question: string,
): Promise<string | undefined> {
	prompt.write(question);
	stdin.setRawMode?.(true);
	stdin.setEncoding("utf8");
	stdin.resume();
	return new Promise((resolve) => {
		let typed = "";
		const finish = (answer: string | undefined) => {
			stdin.removeListener("data", onKeys);
			stdin.setRawMode?.(false);
			stdin.pause();
			prompt.write("\n");
			resolve(answer?.trim());
		};
		const onKeys = (keys: string) => {
			for (const key of keys) {
				if (ENTER.has(key)) return finish(typed);
				if (key === CTRL_C || key === CTRL_D) return finish(undefined);
				if (BACKSPACE.has(key)) typed = typed.slice(0, -1);
				else typed += key;
			}
		};
		stdin.on("data", onKeys);
	});
}
