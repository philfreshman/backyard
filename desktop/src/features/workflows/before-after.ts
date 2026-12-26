import type { ComparedRow, LineChange } from "../../api";
import { element } from "../../shared/dom";

/** Unchanged lines shown around each change. */
const CONTEXT_LINES = 3;
/** Fewer lines than this are shown, as saying that they are left out takes as much room. */
const MIN_LEFT_OUT = 2;

type Side = "before" | "after";
type Block = ComparedRow[] | { leftOut: number };

/** What a screen reader says for the marks and colors. */
const CHANGE_WORDS: Record<LineChange, Record<Side, string>> = {
    same: { before: "", after: "" },
    changed: { before: "Old: ", after: "New: " },
    added: { before: "", after: "Added: " },
    removed: { before: "Removed: ", after: "" },
};
const MARKS: Record<Side, string> = { before: "\u2212", after: "+" };

/** Two versions of a file side by side, or below each other where there is little room. */
export function beforeAfterView(name: string, rows: ComparedRow[]): HTMLElement {
    const table = element("table", "before-after");
    // The narrow layout changes `display`, and with it WebKit would drop the roles.
    table.setAttribute("role", "table");
    const head = tableRow(["before", "after"].map(columnHead));
    const thead = withRole(element("thead", ""), "rowgroup");
    thead.append(head);
    const body = withRole(element("tbody", ""), "rowgroup");
    body.append(
        ...blocks(rows).flatMap((block) => ("leftOut" in block ? [gap(block)] : lines(block))),
    );
    table.append(element("caption", "visually-hidden", `Before and after: ${name}`), thead, body);
    const container = element("div", "before-after-container");
    container.append(table);
    return container;
}

/** Splits the rows into the ones to show and the ones to leave out. */
function blocks(rows: ComparedRow[]): Block[] {
    const isNearChange = nearChanges(rows);
    const result: Block[] = [];
    let start = 0;
    while (start < rows.length) {
        let end = start + 1;
        while (end < rows.length && isNearChange[end] === isNearChange[start]) end += 1;
        const isLeftOut = !isNearChange[start] && end - start >= MIN_LEFT_OUT;
        result.push(isLeftOut ? { leftOut: end - start } : rows.slice(start, end));
        start = end;
    }
    return result;
}

function nearChanges(rows: ComparedRow[]): boolean[] {
    const isNear = rows.map(() => false);
    rows.forEach(({ change }, index) => {
        if (change === "same") return;
        const last = Math.min(index + CONTEXT_LINES, rows.length - 1);
        for (let near = Math.max(index - CONTEXT_LINES, 0); near <= last; near += 1)
            isNear[near] = true;
    });
    return isNear;
}

function columnHead(side: string): HTMLElement {
    const head = withRole(
        element("th", "", side === "before" ? "Before" : "After"),
        "columnheader",
    );
    head.scope = "col";
    return head;
}

function gap({ leftOut }: { leftOut: number }): HTMLElement {
    const cell = withRole(element("td", "left-out", `${leftOut} unchanged lines`), "cell");
    cell.colSpan = 2;
    return tableRow([cell]);
}

const lines = (rows: ComparedRow[]) =>
    rows.map((row) => {
        const line = tableRow([lineCell(row, "before"), lineCell(row, "after")]);
        line.dataset.change = row.change;
        return line;
    });

function lineCell({ change, ...sides }: ComparedRow, side: Side): HTMLElement {
    const cell = withRole(element("td", side), "cell");
    const line = sides[side];
    if (!line) {
        cell.classList.add("no-line");
        return cell;
    }
    cell.append(element("span", "line-number", String(line.number)));
    if (change !== "same") {
        const mark = element("span", "line-mark", `${MARKS[side]}`);
        mark.ariaHidden = "true";
        cell.append(element("span", "visually-hidden", CHANGE_WORDS[change][side]), mark);
    }
    cell.append(element("code", "", line.text));
    return cell;
}

function tableRow(cells: HTMLElement[]): HTMLElement {
    const row = withRole(element("tr", ""), "row");
    row.append(...cells);
    return row;
}

function withRole<T extends HTMLElement>(node: T, role: string): T {
    node.setAttribute("role", role);
    return node;
}
