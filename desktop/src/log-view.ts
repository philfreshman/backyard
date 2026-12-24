import type { LogLine, LogLines } from "./api";
import { element } from "./dom";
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

  /** Makes room for another log. */
  clear(label: string): void {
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
    const blocks = toBlocks(first, lines);
    this.element.prepend(...blocks);
    this.blocks.unshift(...blocks);
    this.first = first;
    this.count += lines.length;
    this.scrollTo(scrollTop + this.element.scrollHeight - scrollHeight);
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
    this.lastTop = scrollTop;
    if (isAtEnd) this.setFollowing(true);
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
  }

  private append(lines: LogLine[]): void {
    const last = this.blocks.at(-1);
    const room = last ? BLOCK_LINES - last.childElementCount : 0;
    const next = this.first + this.count;
    last?.append(...lines.slice(0, room).map((line, index) => lineElement(next + index, line)));
    const blocks = toBlocks(next + room, lines.slice(room));
    this.newest.before(...blocks);
    this.blocks.push(...blocks);
    this.count += lines.length;
  }

  private showNewest(lines: LogLine[]): void {
    this.newestCount = lines.length;
    const next = this.first + this.count;
    this.newest.replaceChildren(...lines.map((line, index) => lineElement(next + index, line)));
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
}

function toBlocks(first: number, lines: LogLine[]): HTMLElement[] {
  const blocks: HTMLElement[] = [];
  for (let begin = 0; begin < lines.length; begin += BLOCK_LINES) {
    const block = element("div", "log-block");
    const part = lines.slice(begin, begin + BLOCK_LINES);
    block.append(...part.map((line, index) => lineElement(first + begin + index, line)));
    blocks.push(block);
  }
  return blocks;
}

function lineElement(number: number, line: LogLine): HTMLElement {
  const { kind, pieces } = readLine(line.text);
  const node = element("div", "log-line");
  node.dataset.kind = kind;
  // Shown by the style sheet, so that copied text is free of the numbers.
  node.dataset.line = String(number + 1);
  for (const { text, style } of pieces) {
    node.append(style ? element("span", style, text) : text);
  }
  return node;
}
