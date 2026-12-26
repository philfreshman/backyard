import { actionButton, paragraph } from "../../shared/controls";
import { element } from "../../shared/dom";
import type { HistoryRow } from "./job-history-rows";
import { type JobResult, startText } from "./job-history-texts";

/** What the buttons of a row do. */
export interface RowActions {
    openOnGithub(row: HistoryRow): void;
    openLog(row: HistoryRow): void;
    openGithubLogs(row: HistoryRow): void;
}

/** One row of the list. */
export class RowView {
    readonly element = element("tr", "");
    private readonly name = element("span", "history-name");
    private readonly origin = element("span", "hint");
    private readonly branch = element("span", "history-branch");
    private readonly commit = element("code", "hint");
    private readonly label = element("span", "history-result");
    private readonly note = element("span", "hint");
    private readonly result = cell("td", "result", this.label, " ", this.note);
    private readonly fix = paragraph("", "hint");
    private readonly fixTitle = element("summary", "", "What you can do");
    private readonly advice = element("details", "history-advice");
    private readonly started = element("time", "");
    private readonly time = element("span", "history-time");
    private readonly open: HTMLButtonElement;
    private readonly log: HTMLButtonElement;
    private readonly githubLogs: HTMLButtonElement;
    private row: HistoryRow | undefined;
    private shownAt = 0;

    constructor(actions: RowActions) {
        this.open = actionButton("Open", () => {
            if (this.row) actions.openOnGithub(this.row);
        });
        this.log = actionButton("Log", () => {
            if (this.row) actions.openLog(this.row);
        });
        this.githubLogs = actionButton("GitHub logs", () => {
            if (this.row) actions.openGithubLogs(this.row);
        });
        this.log.hidden = true;
        this.advice.append(this.fixTitle, this.fix);
        withRole(this.element, "row");
        const name = withRole(cell("th", "job", this.name, " ", this.origin), "rowheader");
        name.scope = "row";
        this.element.append(
            name,
            cell("td", "branch", this.branch, " ", this.commit),
            this.result,
            cell("td", "started", this.started),
            cell("td", "time", this.time),
            cell("td", "github", this.log, this.githubLogs, this.open),
        );
    }

    /** Not only by its focus, which doesn't show while another window is in front. */
    setRevealed(isRevealed: boolean): void {
        if (isRevealed) this.element.setAttribute("aria-current", "true");
        else this.element.removeAttribute("aria-current");
    }

    /** The whole row, for a user who comes from outside of the list. */
    focusRow(): void {
        this.element.tabIndex = -1;
        this.element.focus({ preventScroll: true });
        this.element.scrollIntoView({ block: "center" });
    }

    show(row: HistoryRow, now: number): void {
        if (row === this.row && !row.isOutdated(this.shownAt, now)) return;
        this.row = row;
        this.shownAt = now;
        this.element.dataset.entry = row.key;
        this.name.textContent = row.name;
        this.origin.textContent = row.origin;
        this.branch.textContent = row.branch;
        this.commit.textContent = row.commit;
        this.showResult(row.result(now));
        this.started.textContent = startText(row.startedAt, now);
        this.started.dateTime = new Date(row.startedAt).toISOString();
        this.time.textContent = row.time(now);
        this.open.setAttribute("aria-label", `Open ${row.name} on GitHub`);
        this.log.setAttribute("aria-label", `Log of ${row.name}`);
        this.githubLogs.hidden = row.onGithub === null;
        this.githubLogs.setAttribute("aria-label", `Logs of ${row.name} on GitHub`);
        this.fixTitle.setAttribute("aria-label", `What you can do about ${row.name}`);
    }

    offerLog(hasLog: boolean): void {
        this.log.hidden = !hasLog;
    }

    focus(): void {
        (this.log.hidden ? this.open : this.log).focus();
    }

    focusGithubLogs(): void {
        this.githubLogs.focus();
    }

    private showResult({ group, label, note, fix }: JobResult): void {
        this.label.textContent = label;
        this.label.dataset.result = group;
        this.note.textContent = note ?? "";
        this.fix.textContent = fix ?? "";
        if (fix === undefined) this.advice.remove();
        else if (this.advice.parentElement === null) this.result.append(" ", this.advice);
    }
}

function cell<K extends "th" | "td">(
    tag: K,
    column: string,
    ...content: (Node | string)[]
): HTMLElementTagNameMap[K] {
    const node = withRole(element(tag, ""), "cell");
    node.dataset.cell = column;
    node.append(...content);
    return node;
}

export function withRole<T extends HTMLElement>(node: T, role: string): T {
    node.setAttribute("role", role);
    return node;
}
