// @vitest-environment happy-dom
import { describe, expect, it } from "vitest";
import type { ComparedRow, LineChange } from "../src/api";
import { beforeAfterView } from "../src/features/workflows/before-after";

const row = (change: LineChange, before: [number, string] | null, after = before): ComparedRow => ({
    change,
    before: before && { number: before[0], text: before[1] },
    after: after && { number: after[0], text: after[1] },
});

const cells = (view: HTMLElement) =>
    [...view.querySelectorAll("tbody tr")].map((line) =>
        [...line.querySelectorAll("td")].map((cell) => cell.textContent),
    );

describe("before and after", () => {
    it("puts the old and the new line next to each other", () => {
        const view = beforeAfterView("ci.yml", [
            row("same", [1, "jobs:"]),
            row("added", null, [2, "  pick:"]),
            row("changed", [2, "    runs-on: a"], [3, "    runs-on: b"]),
            row("removed", [3, "  old:"], null),
        ]);

        expect(view.querySelector("caption")?.textContent).toBe("Before and after: ci.yml");
        expect([...view.querySelectorAll("th")].map((head) => head.textContent)).toEqual([
            "Before",
            "After",
        ]);
        // Says in words what the colors show.
        expect(cells(view)).toEqual([
            ["1jobs:", "1jobs:"],
            ["", "2Added: +  pick:"],
            ["2Old: −    runs-on: a", "3New: +    runs-on: b"],
            ["3Removed: −  old:", ""],
        ]);
    });

    it("leaves out long stretches without a change", () => {
        const same = (from: number, to: number) =>
            Array.from({ length: to - from + 1 }, (_, i) =>
                row("same", [from + i, `line ${from + i}`]),
            );

        const view = beforeAfterView("ci.yml", [
            ...same(1, 20),
            row("changed", [21, "old"], [21, "new"]),
            ...same(22, 26),
        ]);

        const shown = cells(view);
        expect(shown[0]).toEqual(["17 unchanged lines"]);
        expect(shown[1]?.[0]).toBe("18line 18");
        expect(shown.at(-2)?.[0]).toBe("24line 24");
        expect(shown.at(-1)).toEqual(["2 unchanged lines"]);
    });

    it("shows a single unchanged line instead of counting it", () => {
        const view = beforeAfterView("ci.yml", [
            row("added", null, [1, "new"]),
            ...[1, 2, 3, 4].map((number) => row("same", [number, `line ${number}`])),
        ]);

        expect(cells(view).at(-1)?.[0]).toBe("4line 4");
    });

    it("shows the file as text, never as HTML", () => {
        const markup = "<img src=x onerror=alert(1)>";

        const view = beforeAfterView(markup, [row("changed", [1, markup], [1, markup])]);

        expect(view.querySelector("img")).toBeNull();
        expect(view.querySelector("code")?.textContent).toBe(markup);
    });
});
