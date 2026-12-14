// How a line of a job's log shows in the window. The runner writes each
// line as `<UTC time>Z <text>`, with ANSI colour codes in the text, and puts
// a byte order mark before a page's first line (see "Where the data comes
// from" in docs/storage.md). The text is the job's: it becomes text and
// colours, never HTML (see "Security" in docs/security.md).

/** A run of a line's text in one style. */
interface LogPiece {
	text: string;
	/** The CSS classes of its colour and weight, such as `ansi-red ansi-bold`; empty for none. */
	style: string;
}

/** A line of the log, ready to show. */
export interface LogLine {
	/** The text alone, without the time or any terminal code, for search and copy. */
	text: string;
	pieces: LogPiece[];
}

const RUNNER_TIME = /^\uFEFF?\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?Z /;

const ESC = "\u001b";
const BEL = "\u0007";

/**
 * A terminal code: a colour (`ESC [ … m`, group 1 holds its numbers),
 * another control sequence, such as clearing the line, or an operating
 * system command, such as a link.
 */
const TERMINAL_CODE = new RegExp(
	`${ESC}\\[([\\d;]*)m|${ESC}\\[[\\d;?]*[A-Za-z]|${ESC}\\][^${BEL}${ESC}]*(?:${BEL}|${ESC}\\\\)?`,
	"g",
);

const COLOURS = [
	"black",
	"red",
	"green",
	"yellow",
	"blue",
	"magenta",
	"cyan",
	"white",
];

/** The colour and weight in force at a point of the line. */
interface Style {
	colour?: string;
	bold: boolean;
}

/** A raw line of the job's log as the window shows it. */
export function readLogLine(raw: string): LogLine {
	const line = raw.replace(RUNNER_TIME, "").replace(/^\uFEFF/, "");
	const pieces: LogPiece[] = [];
	let style: Style = { bold: false };
	let start = 0;
	for (const code of line.matchAll(TERMINAL_CODE)) {
		addPiece(pieces, line.slice(start, code.index), style);
		if (code[1] !== undefined) style = applyColourCode(style, code[1]);
		start = code.index + code[0].length;
	}
	addPiece(pieces, line.slice(start), style);
	return { text: pieces.map((piece) => piece.text).join(""), pieces };
}

/** Adds `text` in `style`, joined to the last piece when that has the same style. */
function addPiece(pieces: LogPiece[], text: string, style: Style): void {
	if (text === "") return;
	const classes = [
		style.colour && `ansi-${style.colour}`,
		style.bold && "ansi-bold",
	];
	const styleClasses = classes.filter(Boolean).join(" ");
	const last = pieces.at(-1);
	if (last?.style === styleClasses) last.text += text;
	else pieces.push({ text, style: styleClasses });
}

/** The style after a colour code with `numbers`, such as `36;1`. */
function applyColourCode(style: Style, numbers: string): Style {
	const codes = numbers === "" ? [0] : numbers.split(";").map(Number);
	let next = { ...style };
	for (let index = 0; index < codes.length; index++) {
		const code = codes[index] ?? 0;
		if (code === 38 || code === 48) {
			// An extended colour: `38;5;n` or `38;2;r;g;b`. Its numbers are skipped.
			index += codes[index + 1] === 5 ? 2 : 4;
		} else {
			next = applyCode(next, code);
		}
	}
	return next;
}

function applyCode(style: Style, code: number): Style {
	if (code === 0) return { bold: false };
	if (code === 1) return { ...style, bold: true };
	if (code === 22) return { ...style, bold: false };
	if (code === 39) return { bold: style.bold };
	if (code >= 30 && code <= 37) return { ...style, colour: COLOURS[code - 30] };
	if (code >= 90 && code <= 97) {
		return { ...style, colour: `bright-${COLOURS[code - 90]}` };
	}
	return style;
}
