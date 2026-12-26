import type { LogLine, LogLines, LogPart } from "../../api";
import { element } from "../../shared/dom";
import { markPieces } from "./log-marks";
import { readLine } from "./log-text";

/** So many lines at once keep the window quick. The oldest go first, and can be asked for again. */
const MAX_LINES = 10_000;
/** Lines go in blocks, so that many can go away at once. */
const BLOCK_LINES = 200;
/** Fractions of a pixel and the like don't count as scrolling up. */
const END_TOLERANCE = 8;

/** Shows lines that follow each other, and stays at the newest one until the user scrolls up.
 *
 * It knows nothing of jobs or steps, or of where the lines come from. */
export class LogView {
    readonly element = element("div", "log");
    /** The lines after the last block. They come again each time. */
    private readonly newest = element("div", "log-block");
    /** Stands in for the lines of an empty log. */
    private readonly note = element("p", "log-note hint");
    private blocks: HTMLElement[] = [];
    private first = 0;
    private count = 0;
    private newestCount = 0;
    private knownEnd = 0;
    private follows = true;
    private lastTop = 0;
    /** The user was led to lines before the end, so the end of the box isn't the end of the log. */
    private isExcerpt = false;
    /** What to mark in the lines. */
    private pattern: RegExp | null = null;
    /** The number of the line that the view points at. */
    private revealed: number | undefined;
    /** What the program printed in each line that is here. */
    private readonly printed = new WeakMap<Element, LogLine>();

    constructor(private readonly onFollow: () => void) {
        this.element.setAttribute("role", "region");
        // So that the keyboard can scroll it.
        this.element.tabIndex = 0;
        this.element.append(this.newest, this.note);
        this.element.addEventListener("scroll", () => this.onScroll());
    }

    get isFollowing(): boolean {
        return this.follows;
    }

    /** The number of the first line that is here, counted from 0. */
    get begin(): number {
        return this.first;
    }

    /** The number of the next line that is missing, or null if there is none yet. */
    get next(): number | null {
        return this.count === 0 ? null : this.first + this.count;
    }

    /** How many lines there are up to the newest one, counted from the start of the log. */
    get end(): number {
        return this.knownEnd;
    }

    get isEmpty(): boolean {
        return this.count + this.newestCount === 0;
    }

    /** Whether there are lines after the ones that are here. */
    get hasLater(): boolean {
        return this.first + this.count + this.newestCount < this.knownEnd;
    }

    /** Makes room for another log. */
    clear(label: string): void {
        this.revealed = undefined;
        this.element.setAttribute("aria-label", label);
        this.reset(0);
        this.showNewest([]);
        this.knownEnd = 0;
        this.lastTop = 0;
        this.note.textContent = "";
    }

    /** What to say in place of lines. The box stays, or it would lose the keyboard focus. */
    explainEmpty(note: string): void {
        this.note.textContent = this.isEmpty ? note : "";
        this.note.hidden = !this.isEmpty;
    }

    /** Takes in the lines after `next`. */
    show({ first, lines }: LogLines, newest: LogLine[]): void {
        // The browser tells of scrolling only with the next frame, and this would undo it.
        this.onScroll();
        const isNew = this.isEmpty;
        this.knownEnd = first + lines.length + newest.length;
        if (!isNew && !this.follows && !this.hasRoomFor(first)) return;
        // The first lines, or too many came in between.
        if (first !== this.next) this.reset(first);
        this.append(lines);
        this.showNewest(newest);
        this.isExcerpt &&= this.hasLater;
        if (this.follows) this.forgetOldest();
        if (this.follows || isNew) this.scrollToEnd();
    }

    /** What the user reads must not go away, however much is printed. */
    private hasRoomFor(first: number): boolean {
        return (this.next === null || first === this.next) && this.count < MAX_LINES;
    }

    /** Puts the lines before `begin` on top, and keeps what the user sees in its place. */
    showEarlier({ first, lines }: LogLines): void {
        if (first + lines.length !== this.first) return;
        const { scrollHeight, scrollTop } = this.element;
        const blocks = this.toBlocks(first, lines);
        this.element.prepend(...blocks);
        this.blocks.unshift(...blocks);
        this.first = first;
        this.count += lines.length;
        this.scrollTo(scrollTop + this.element.scrollHeight - scrollHeight);
    }

    /** Shows lines from the middle of a log in place of those that are here. */
    showPart(part: LogPart): void {
        this.reset(part.first);
        this.showLater(part);
        this.isExcerpt = this.hasLater;
    }

    /** Puts the lines after the last one that is here below it. */
    showLater({ first, end, lines }: LogPart): void {
        if (first !== this.first + this.count) return;
        this.append(lines);
        this.showNewest([]);
        this.knownEnd = Math.max(this.knownEnd, end);
        this.isExcerpt &&= this.hasLater;
    }

    /** Marks what the pattern finds in all lines, also in those that are still to come. The view no
     * longer points at the line it led to before. */
    mark(pattern: RegExp | null): void {
        this.pattern = pattern;
        this.pointAt(undefined);
        for (const node of this.element.querySelectorAll<HTMLElement>(".log-line")) {
            const line = this.printed.get(node);
            const isMarked = node.querySelector("mark") !== null;
            const hasHit = pattern !== null && (node.textContent ?? "").search(pattern) !== -1;
            if (line && (isMarked || hasHit)) this.write(node, line);
        }
    }

    has(number: number): boolean {
        return this.lineNode(number) !== null;
    }

    /** Points at a line and brings it into view. */
    reveal(number: number): void {
        this.setFollowing(false);
        this.pointAt(number);
        const node = this.lineNode(number);
        if (!node) return;
        const [line, box] = [node.getBoundingClientRect(), this.element.getBoundingClientRect()];
        const margin = (this.element.clientHeight - line.height) / 2;
        this.scrollTo(this.element.scrollTop + line.top - box.top - margin);
        // In a small window the steps are above the log, and can push it out of sight.
        this.element.scrollIntoView({ block: "nearest" });
    }

    private pointAt(number: number | undefined): void {
        if (this.revealed !== undefined) {
            this.lineNode(this.revealed)?.removeAttribute("aria-current");
        }
        this.revealed = number;
        if (number !== undefined) this.lineNode(number)?.setAttribute("aria-current", "true");
    }

    private lineNode(number: number): Element | null {
        return this.element.querySelector(`[data-line="${number + 1}"]`);
    }

    follow(): void {
        this.setFollowing(true);
        this.scrollToEnd();
    }

    stopFollowing(): void {
        this.setFollowing(false);
    }

    private setFollowing(follows: boolean): void {
        if (this.follows === follows) return;
        this.follows = follows;
        this.onFollow();
    }

    private onScroll(): void {
        const { scrollTop, scrollHeight, clientHeight } = this.element;
        const isAtEnd = scrollHeight - scrollTop - clientHeight <= END_TOLERANCE;
        const isUp = scrollTop < this.lastTop;
        const isRevealed = this.revealed !== undefined && scrollTop === this.lastTop;
        this.lastTop = scrollTop;
        // The browser also tells of the scrolling to a line that the user was led to.
        if (isRevealed) return;
        if (isAtEnd && !this.isExcerpt) this.setFollowing(true);
        else if (isUp) this.setFollowing(false);
    }

    private scrollToEnd(): void {
        this.scrollTo(this.element.scrollHeight);
    }

    private scrollTo(top: number): void {
        this.element.scrollTop = top;
        // The browser may have limited it.
        this.lastTop = this.element.scrollTop;
    }

    private reset(first: number): void {
        for (const block of this.blocks) block.remove();
        this.blocks = [];
        this.first = first;
        this.count = 0;
        this.isExcerpt = false;
    }

    private append(lines: LogLine[]): void {
        const last = this.blocks.at(-1);
        const room = last ? BLOCK_LINES - last.childElementCount : 0;
        const next = this.first + this.count;
        last?.append(...this.toLines(next, lines.slice(0, room)));
        const blocks = this.toBlocks(next + room, lines.slice(room));
        this.newest.before(...blocks);
        this.blocks.push(...blocks);
        this.count += lines.length;
    }

    private showNewest(lines: LogLine[]): void {
        this.newestCount = lines.length;
        const next = this.first + this.count;
        this.newest.replaceChildren(...this.toLines(next, lines));
    }

    private forgetOldest(): void {
        while (this.count > MAX_LINES) {
            const block = this.blocks.shift();
            if (!block) return;
            block.remove();
            this.first += block.childElementCount;
            this.count -= block.childElementCount;
        }
    }
    private toBlocks(first: number, lines: LogLine[]): HTMLElement[] {
        const blocks: HTMLElement[] = [];
        for (let begin = 0; begin < lines.length; begin += BLOCK_LINES) {
            const block = element("div", "log-block");
            block.append(...this.toLines(first + begin, lines.slice(begin, begin + BLOCK_LINES)));
            blocks.push(block);
        }
        return blocks;
    }

    private toLines(first: number, lines: LogLine[]): HTMLElement[] {
        return lines.map((line, index) => this.toLine(first + index, line));
    }

    private toLine(number: number, line: LogLine): HTMLElement {
        const node = element("div", "log-line");
        // Shown by the style sheet, so that copied text is free of the numbers.
        node.dataset.line = String(number + 1);
        if (number === this.revealed) node.setAttribute("aria-current", "true");
        this.printed.set(node, line);
        this.write(node, line);
        return node;
    }

    private write(node: HTMLElement, line: LogLine): void {
        const { kind, pieces } = readLine(line.text);
        node.dataset.kind = kind;
        node.replaceChildren(
            ...markPieces(pieces, this.pattern).map(({ text, style, isHit }) => {
                if (isHit) return element("mark", style, text);
                return style ? element("span", style, text) : text;
            }),
        );
    }
}
