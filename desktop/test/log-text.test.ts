import { describe, expect, it } from "vitest";
import { readLine } from "../src/features/runs/log-text";
import examples from "./support/log-lines.json";

const ESC = "\u001b";

describe("a line of a log", () => {
    it("stays as it is without colors", () => {
        expect(readLine("  <b>one</b> & two")).toEqual({
            kind: "text",
            pieces: [{ text: "  <b>one</b> & two", style: "" }],
        });
    });

    it("has its colors as styles", () => {
        const { pieces } = readLine(
            `a ${ESC}[1;31mred${ESC}[39m bold${ESC}[0m b ${ESC}[42;90mon green`,
        );

        expect(pieces).toEqual([
            { text: "a ", style: "" },
            { text: "red", style: "bold color-1" },
            { text: " bold", style: "bold" },
            { text: " b ", style: "" },
            { text: "on green", style: "color-8 on-2" },
        ]);
    });

    it("knows the first of 256 colors and leaves the others out", () => {
        const { pieces } = readLine(
            `${ESC}[38;5;9mbright${ESC}[38;5;200mpink${ESC}[1;38;2;1;2;31mtrue${ESC}[mend`,
        );

        expect(pieces).toEqual([
            { text: "bright", style: "color-9" },
            { text: "pink", style: "" },
            { text: "true", style: "bold" },
            { text: "end", style: "" },
        ]);
    });

    it("knows swapped colors, as test runners print them", () => {
        const { pieces } = readLine(`${ESC}[1;7;31m FAIL ${ESC}[27m a${ESC}[0;7m b`);

        expect(pieces).toEqual([
            { text: " FAIL ", style: "bold on-1" },
            { text: " a", style: "bold color-1" },
            { text: " b", style: "on-7" },
        ]);
    });

    it("shows nothing of what only a terminal understands", () => {
        const link = `${ESC}]8;;https://example.com${ESC}\\link${ESC}]8;;\u0007`;

        const { pieces } = readLine(`${ESC}[2K${ESC}[1Gone\u0008 ${link}\ttab${ESC}(B${ESC}`);

        expect(pieces.map(({ text }) => text).join("")).toBe("one link\ttab");
    });

    it("can't change the order of the letters or hide a command", () => {
        const { pieces } = readLine("safe \u202etxt.exe\u202c \u2067a\u2069 \u009b31m \u05d0");

        expect(pieces).toEqual([{ text: "safe txt.exe a 31m \u05d0", style: "" }]);
    });

    it("doesn't come in more pieces than it has styles", () => {
        const rainbow = [..."rainbow"]
            .map((letter, n) => `${ESC}[38;5;${100 + n}m${letter}`)
            .join("");

        expect(readLine(rainbow).pieces).toEqual([{ text: "rainbow", style: "" }]);
    });

    it("gives up on colors in a line that has hundreds of them", () => {
        const { pieces } = readLine(`${ESC}[31ma${ESC}[32mb`.repeat(1000));

        expect(pieces.length).toBeLessThanOrEqual(201);
        expect(pieces.map(({ text }) => text).join("")).toBe("ab".repeat(1000));
    });

    it("shows the last state of a line that was written over", () => {
        expect(readLine("10 %\r100 %").pieces).toEqual([{ text: "100 %", style: "" }]);
        expect(readLine("done\r").pieces).toEqual([{ text: "done", style: "" }]);
    });

    it.each([
        ["##[error]It broke", "error", "Error: It broke"],
        ["##[warning]Careful", "warning", "Warning: Careful"],
        ["##[notice]By the way", "notice", "Notice: By the way"],
        ["##[debug]Details", "debug", "Debug: Details"],
        ["##[group]Install", "group", "Install"],
        ["##[section]Start", "group", "Start"],
        ["##[command]git fetch", "command", "git fetch"],
        ["##[endgroup]", "groupEnd", ""],
        ["##[other]left alone", "text", "##[other]left alone"],
        ["said ##[error]", "text", "said ##[error]"],
    ])("reads %s as %s", (line, kind, text) => {
        const read = readLine(line);

        expect(read.kind).toBe(kind);
        expect(read.pieces.map((piece) => piece.text).join("")).toBe(text);
    });

    it.each(examples)("shows of $line what a search finds", ({ line, plain }) => {
        const { kind, pieces } = readLine(line);

        // The style sheet hides the end of a group.
        const shown = kind === "groupEnd" ? null : pieces.map(({ text }) => text).join("");
        expect(shown).toBe(plain);
    });
});
