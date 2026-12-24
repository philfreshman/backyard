import type { LinePiece } from "./log-text";

/** Finds plain text like the app does: capital letters don't matter. */
export function searchPattern(text: string): RegExp | null {
    if (text === "") return null;
    return new RegExp(text.replace(/[\\^$.*+?()[\]{}|/]/g, "\\$&"), "giu");
}

export interface MarkedPiece extends LinePiece {
    isHit: boolean;
}

/** Cuts the pieces of a line where hits begin and end. A hit can go across several of them. */
export function markPieces(pieces: LinePiece[], pattern: RegExp | null): MarkedPiece[] {
    const text = pieces.map((piece) => piece.text).join("");
    const edges = pattern
        ? [...text.matchAll(pattern)].flatMap(({ index, 0: { length } }) => [index, index + length])
        : [];
    const marked: MarkedPiece[] = [];
    let begin = 0;
    let edge = 0;
    for (const { text: rest, style } of pieces) {
        const pieceEnd = begin + rest.length;
        while (begin < pieceEnd) {
            while ((edges[edge] ?? Infinity) <= begin) edge += 1;
            const end = Math.min(pieceEnd, edges[edge] ?? Infinity);
            marked.push({ text: text.slice(begin, end), style, isHit: edge % 2 === 1 });
            begin = end;
        }
    }
    return marked;
}
