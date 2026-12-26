/** What the runner says about a line with a mark like `##[error]`. */
export type LineKind =
    "text" | "error" | "warning" | "notice" | "debug" | "command" | "group" | "groupEnd";

export interface LinePiece {
    text: string;
    /** Class names of `.log` in styles/job-log.css. */
    style: string;
}

export interface ReadLine {
    kind: LineKind;
    pieces: LinePiece[];
}

/** The words make up for the color, for those who don't see it. */
const MARKS: Record<string, [kind: LineKind, label: string]> = {
    error: ["error", "Error: "],
    warning: ["warning", "Warning: "],
    notice: ["notice", "Notice: "],
    debug: ["debug", "Debug: "],
    command: ["command", ""],
    group: ["group", ""],
    section: ["group", ""],
    endgroup: ["groupEnd", ""],
};

const MARK = /^##\[(\w+)\]/;

/** Reads a line as a program printed it. The result is text, never HTML. */
export function readLine(line: string): ReadLine {
    const name = MARK.exec(line)?.[1];
    const mark = name === undefined ? undefined : MARKS[name];
    if (name === undefined || mark === undefined) return { kind: "text", pieces: readPieces(line) };
    const [kind, label] = mark;
    const pieces = readPieces(line.slice(`##[${name}]`.length));
    return { kind, pieces: label ? [{ text: label, style: "bold" }, ...pieces] : pieces };
}

const [BELL, ESCAPE] = [7, 27].map((code) => String.fromCharCode(code));

/** What a terminal does something with: colors, or else one of the commands that are left out. */
const ESCAPES = new RegExp(
    [
        `${ESCAPE}\\[([0-9;:]*)m`,
        `${ESCAPE}\\[[0-?]*[ -/]*[@-~]?`,
        `${ESCAPE}\\][^${BELL}${ESCAPE}]*(?:${BELL}|${ESCAPE}\\\\)?`,
        `${ESCAPE}[ -/]*[0-~]?`,
    ].join("|"),
    "g",
);

/** Characters that don't show, but turn the text after them around. The letters could then read as
 * something else than what was printed. */
const isTurn = (character: string): boolean =>
    (character >= "\u202a" && character <= "\u202e") ||
    (character >= "\u2066" && character <= "\u2069");

const [DELETE, LAST_CONTROL] = ["\u007f", "\u009f"];

/** All but the tab. */
const isControl = (character: string): boolean =>
    (character < " " && character !== "\t") || (character >= DELETE && character <= LAST_CONTROL);

export const withoutControls = (text: string): string =>
    [...text].filter((character) => !isControl(character) && !isTurn(character)).join("");

/** Each piece is an element of the page, and a line can have a color for each letter. */
const MAX_PIECES = 200;

function readPieces(line: string): LinePiece[] {
    const text = lastState(line);
    const pieces: LinePiece[] = [];
    const style = new Style();
    const add = (raw: string) => {
        const shown = withoutControls(raw);
        if (!shown) return;
        const last = pieces.at(-1);
        const name = style.toString();
        if (last && (last.style === name || pieces.length === MAX_PIECES)) last.text += shown;
        else pieces.push({ text: shown, style: name });
    };
    let read = 0;
    for (const escape of text.matchAll(ESCAPES)) {
        add(text.slice(read, escape.index));
        read = escape.index + escape[0].length;
        if (escape[1] !== undefined) style.apply(escape[1]);
    }
    add(text.slice(read));
    return pieces;
}

/** Progress is often printed over and over in the same line. */
function lastState(line: string): string {
    const states = line.split("\r").filter((state) => state !== "");
    return states.at(-1) ?? "";
}

const BRIGHT = 8;
const NAMED_COLORS = 16;
/** White, which text has without a color. */
const DEFAULT_COLOR = 7;

/** The colors and the like that hold from some place in a line on. */
class Style {
    private bold = false;
    private italic = false;
    private underline = false;
    private isSwapped = false;
    private color: number | undefined;
    private background: number | undefined;

    apply(parameters: string): void {
        const codes = parameters.split(/[;:]/).map(Number);
        for (let index = 0; index < codes.length; index += 1) {
            const code = codes[index] ?? 0;
            if (code === 38 || code === 48) {
                const [color, length] = extendedColor(codes.slice(index + 1));
                if (code === 38) this.color = color;
                else this.background = color;
                index += length;
            } else this.applyCode(code);
        }
    }

    private applyCode(code: number): void {
        if (code === 0) this.reset();
        else if (code === 1) this.bold = true;
        else if (code === 3) this.italic = true;
        else if (code === 4) this.underline = true;
        else if (code === 7) this.isSwapped = true;
        else if (code === 22) this.bold = false;
        else if (code === 23) this.italic = false;
        else if (code === 24) this.underline = false;
        else if (code === 27) this.isSwapped = false;
        else if (code >= 30 && code <= 37) this.color = code - 30;
        else if (code === 39) this.color = undefined;
        else if (code >= 40 && code <= 47) this.background = code - 40;
        else if (code === 49) this.background = undefined;
        else if (code >= 90 && code <= 97) this.color = code - 90 + BRIGHT;
        else if (code >= 100 && code <= 107) this.background = code - 100 + BRIGHT;
    }

    private reset(): void {
        this.bold = this.italic = this.underline = this.isSwapped = false;
        this.color = this.background = undefined;
    }

    toString(): string {
        // Text on a color is dark in the style sheet, whatever color it asks for.
        const color = this.isSwapped ? undefined : this.color;
        const background = this.isSwapped ? (this.color ?? DEFAULT_COLOR) : this.background;
        const names = [
            this.bold && "bold",
            this.italic && "italic",
            this.underline && "underline",
            color !== undefined && `color-${color}`,
            background !== undefined && `on-${background}`,
        ];
        return names.filter(Boolean).join(" ");
    }
}

/** `5;n` is one of 256 colors, `2;r;g;b` is any. Only the first 16 are sure to be readable here. */
function extendedColor([form, color]: number[]): [color: number | undefined, length: number] {
    if (form === 2) return [undefined, 4];
    if (form !== 5) return [undefined, 1];
    return [color !== undefined && color < NAMED_COLORS ? color : undefined, 2];
}
