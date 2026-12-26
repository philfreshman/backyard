import type { ComparedRow } from "../../src/api";

const ADDED = "+";
const REMOVED = "-";

/** Reads a whole file with its changes, marked as in a diff. A new line right after an old one
 * replaces it. */
export function comparedRows(diff: string): ComparedRow[] {
    const rows: ComparedRow[] = [];
    let before = 0;
    let after = 0;
    for (const line of diff.trimEnd().split("\n")) {
        const [mark, text] = [line.charAt(0), line.slice(1)];
        const old = mark === ADDED ? null : { number: (before += 1), text };
        const next = mark === REMOVED ? null : { number: (after += 1), text };
        const last = rows.at(-1);
        if (mark === ADDED && last?.change === "removed") {
            rows[rows.length - 1] = { change: "changed", before: last.before, after: next };
        } else {
            rows.push({ change: changeOf(mark), before: old, after: next });
        }
    }
    return rows;
}

function changeOf(mark: string): ComparedRow["change"] {
    if (mark === ADDED) return "added";
    return mark === REMOVED ? "removed" : "same";
}
