import type { GithubLogApi, GithubPagesApi, JobHistory, JobHistoryApi, JobLogApi } from "../../api";
import { actionButton, paragraph } from "../../shared/controls";
import { element } from "../../shared/dom";
import type { Page } from "../../shared/page";
import type { CannotAsk } from "../workflows/workflows";
import { CannotAskNotice } from "./cannot-ask";
import { GithubRunPage } from "./github-run";
import { type HistoryRow, historyRows, jobKey } from "./job-history-rows";
import { countText, type JobResult, type ResultGroup, startText } from "./job-history-texts";
import { JobLogPage, LOCAL_LOGS } from "./job-log";

type HistoryPageApi = JobHistoryApi & JobLogApi & GithubLogApi & GithubPagesApi;

/** The value of a filter that lets everything through. */
const ALL = "";

const RESULTS: [value: ResultGroup | typeof ALL, label: string][] = [
    [ALL, "All results"],
    ["running", "Running"],
    ["passed", "Passed"],
    ["failed", "Failed"],
    ["cancelled", "Cancelled"],
    ["github", "Went to GitHub"],
    ["other", "Other"],
];

const COLUMNS = ["Job", "Branch", "Result", "Started", "Time", "GitHub"];

const TICK_MS = 1000;

const LISTED = "The jobs that came to this machine, and the runs that went to GitHub instead.";

/** The page with the running and past jobs of this machine, and the runs that didn't come here. */
export class JobHistoryPage implements Page {
    private readonly error = paragraph("", "error");
    private readonly kept = paragraph(LISTED, "hint");
    private readonly unreadable = paragraph(
        "The earlier list couldn't be read, so a new one began, and the saved logs of its jobs were deleted. The old file is still in Backyard's data folder, as jobs.unreadable.json.",
        "hint",
    );
    private readonly repository = element("select", "");
    private readonly result = element("select", "");
    private readonly count = element("span", "hint");
    private readonly filters = element("div", "history-filters");
    private readonly table = element("div", "history");
    private readonly body = element("tbody", "");
    private readonly nothingYet = paragraph(
        "Nothing yet. When you start a run in a linked repository, its jobs show up here as soon as they come to this machine. If the run goes to GitHub, this list says why.",
        "empty",
    );
    private readonly noMatch = element("div", "history-no-match");
    private readonly cannotAsk: CannotAskNotice;
    /** By key. They are kept, so that a change doesn't take the focus from a button. */
    private views = new Map<string, RowView>();
    private rows: HistoryRow[] = [];
    /** The jobs that have a log here. */
    private logs = new Set<number>();
    private readonly list = element("div", "history-list");
    private readonly log: JobLogPage;
    /** The row whose log is open. */
    private openedKey: string | undefined;
    private readonly githubRun: GithubRunPage;
    /** The row whose jobs on GitHub are open. */
    private openedRunKey: string | undefined;
    private drawnAt = 0;
    private isShown = false;
    /** Counts the requests, so that a slow answer can't replace a newer one. */
    private requests = 0;
    private timer: ReturnType<typeof setInterval> | undefined;
    /** The job to put the focus on once the list is there. */
    private toReveal: string | undefined;
    private revealed: RowView | undefined;

    constructor(
        page: HTMLElement,
        private readonly api: HistoryPageApi,
        onShowWorkflows: () => void,
    ) {
        this.cannotAsk = new CannotAskNotice(onShowWorkflows);
        this.log = new JobLogPage(api, () => this.closeLog(), LOCAL_LOGS);
        this.githubRun = new GithubRunPage(api, () => this.closeGithubRun());
        this.githubRun.element.hidden = true;
        this.log.element.hidden = true;
        this.error.setAttribute("role", "alert");
        this.error.hidden = true;
        this.unreadable.hidden = true;
        this.buildFilters();
        this.buildTable();
        this.noMatch.append(
            paragraph("Nothing matches.", "empty"),
            actionButton("Show all", () => this.showAll()),
        );
        this.list.append(
            this.header(),
            this.error,
            this.unreadable,
            this.cannotAsk.element,
            this.filters,
            this.table,
            this.nothingYet,
            this.noMatch,
        );
        page.replaceChildren(this.list, this.log.element, this.githubRun.element);
        this.draw();
        this.nothingYet.hidden = true;
    }

    async listen(): Promise<void> {
        await this.api.onJobHistoryChanged(() => {
            if (this.isShown) void this.refresh();
        });
    }

    setShown(isShown: boolean): void {
        this.isShown = isShown;
        clearInterval(this.timer);
        this.log.setShown(isShown && this.openedKey !== undefined);
        this.githubRun.setShown(isShown && this.openedRunKey !== undefined);
        if (!isShown) {
            this.toReveal = undefined;
            this.revealed?.setRevealed(false);
            return;
        }
        this.timer = setInterval(() => this.tick(), TICK_MS);
        void this.refresh();
    }

    /** Has the page show this job when it next opens, whatever it was filtered by. */
    reveal(jobId: number): void {
        this.repository.value = ALL;
        this.result.value = ALL;
        this.toReveal = jobKey(jobId);
        if (this.openedKey !== undefined) this.closeLog();
        if (this.openedRunKey !== undefined) this.closeGithubRun();
    }

    /** Shows the workflows whose runs never get into this list. */
    showCannotAsk(workflows: CannotAsk[]): void {
        this.cannotAsk.show(workflows);
    }

    private async refresh(): Promise<void> {
        this.requests += 1;
        const request = this.requests;
        try {
            const [history, logs] = await Promise.all([
                this.api.jobHistory(),
                // The list is worth more than the logs.
                this.api.jobLogs().catch(() => []),
            ]);
            if (request !== this.requests) return;
            this.logs = new Set(logs);
            this.show(history);
        } catch (failure) {
            this.showError(failure);
        }
    }

    private show(history: JobHistory): void {
        const { keptDays, wasUnreadable } = history;
        this.rows = historyRows(history);
        this.error.hidden = true;
        this.unreadable.hidden = !wasUnreadable;
        this.kept.textContent = `${LISTED} Each stays in this list for ${keptDays} days.`;
        this.offerRepositories();
        this.draw();
        if (this.toReveal !== undefined) this.showRevealed(this.views.get(this.toReveal));
    }

    private showRevealed(row: RowView | undefined): void {
        this.toReveal = undefined;
        this.revealed?.setRevealed(false);
        this.revealed = row;
        row?.setRevealed(true);
        row?.focusRow();
    }

    private showError(failure: unknown): void {
        this.error.textContent = String(failure);
        this.error.hidden = false;
    }

    private openLog(row: HistoryRow): void {
        if (row.jobId === null) return;
        this.openedKey = row.key;
        this.list.hidden = true;
        this.log.element.hidden = false;
        this.log.open(row, row.jobId);
        this.log.setShown(true);
    }

    private closeLog(): void {
        const view = this.viewOf(this.openedKey);
        this.openedKey = undefined;
        this.log.setShown(false);
        this.log.element.hidden = true;
        this.list.hidden = false;
        if (view) view.focus();
        else this.focusTitle();
    }

    private openGithubRun(row: HistoryRow): void {
        if (row.onGithub === null) return;
        this.openedRunKey = row.key;
        this.list.hidden = true;
        this.githubRun.element.hidden = false;
        this.githubRun.open(row.onGithub);
        this.githubRun.setShown(true);
    }

    private closeGithubRun(): void {
        const view = this.viewOf(this.openedRunKey);
        this.openedRunKey = undefined;
        this.githubRun.close();
        this.githubRun.element.hidden = true;
        this.list.hidden = false;
        if (view) view.focusGithubLogs();
        else this.focusTitle();
    }

    /** The row with this key, unless it is gone. */
    private viewOf(key: string | undefined): RowView | undefined {
        const view = key === undefined ? undefined : this.views.get(key);
        return view?.element.isConnected ? view : undefined;
    }

    private focusTitle(): void {
        this.list.querySelector("h1")?.focus();
    }

    private draw(): void {
        const now = Date.now();
        this.drawnAt = now;
        const opened = this.rows.find((row) => row.key === this.openedKey);
        if (opened) this.log.showRow(opened, now);
        const shown = this.rows.filter((row) => this.matches(row, now));
        this.drawRows(shown, now);
        const count = countText(shown.length, this.rows.length);
        // Screen readers read it out whenever it is set.
        if (this.count.textContent !== count) this.count.textContent = count;
        this.filters.hidden = this.rows.length === 0;
        this.nothingYet.hidden = this.rows.length > 0;
        this.table.hidden = shown.length === 0;
        this.noMatch.hidden = shown.length > 0 || this.rows.length === 0;
    }

    private matches(row: HistoryRow, now: number): boolean {
        const [repository, result] = [this.repository.value, this.result.value];
        return (
            (repository === ALL || row.repository === repository) &&
            (result === ALL || row.result(now).group === result)
        );
    }

    /** Moves no row that stays: moving an element takes the focus from it. */
    private drawRows(rows: HistoryRow[], now: number): void {
        const views = new Map(rows.map(({ key }) => [key, this.views.get(key) ?? this.view()]));
        for (const [key, view] of this.views) if (!views.has(key)) view.element.remove();
        this.views = views;
        rows.forEach((row, index) => {
            const view = views.get(row.key);
            if (!view) return;
            view.show(row, now);
            view.offerLog(row.jobId !== null && this.logs.has(row.jobId));
            const inPlace = this.body.children[index] ?? null;
            if (inPlace !== view.element) this.body.insertBefore(view.element, inPlace);
        });
    }

    private view(): RowView {
        const openOnGithub = ({ repository, page }: HistoryRow) => {
            this.api
                .openOnGithub(repository, page)
                .catch((failure: unknown) => this.showError(failure));
        };
        return new RowView({
            openOnGithub,
            openLog: (row) => this.openLog(row),
            openGithubLogs: (row) => this.openGithubRun(row),
        });
    }

    /** Keeps the time of running jobs going. Ticks can come late, as when the machine slept. */
    private tick(): void {
        const now = Date.now();
        if (this.rows.some((row) => row.isOutdated(this.drawnAt, now))) this.draw();
    }

    private showAll(): void {
        this.repository.value = ALL;
        this.result.value = ALL;
        this.draw();
        // The button that was clicked is gone.
        this.repository.focus();
    }

    /** The chosen repository stays on offer, even if its last entry just left the list. */
    private offerRepositories(): void {
        const chosen = this.repository.value;
        const names = [...new Set(this.rows.map((row) => row.repository))];
        if (chosen !== ALL && !names.includes(chosen)) names.push(chosen);
        names.sort((a, b) => a.localeCompare(b));
        const offered = [...this.repository.options].slice(1).map(({ value }) => value);
        if (offered.join("\n") === names.join("\n")) return;
        this.repository.replaceChildren(
            option(ALL, "All repositories"),
            ...names.map((name) => option(name, name)),
        );
        this.repository.value = chosen;
    }

    private header(): HTMLElement {
        const title = element("h1", "", "Runs");
        // Only for the focus to land on.
        title.tabIndex = -1;
        const text = element("div", "");
        text.append(title, this.kept);
        const header = element("header", "");
        header.append(text);
        return header;
    }

    private buildFilters(): void {
        this.repository.append(option(ALL, "All repositories"));
        this.result.append(...RESULTS.map(([value, label]) => option(value, label)));
        for (const select of [this.repository, this.result]) {
            select.addEventListener("change", () => this.draw());
        }
        this.count.setAttribute("role", "status");
        this.filters.append(
            labelled("Repository", this.repository),
            labelled("Result", this.result),
            this.count,
        );
    }

    private buildTable(): void {
        const head = withRole(element("tr", ""), "row");
        head.append(
            ...COLUMNS.map((name) => {
                const header = withRole(element("th", "", name), "columnheader");
                header.scope = "col";
                return header;
            }),
        );
        const top = element("thead", "");
        top.append(head);
        // The narrow layout changes `display`, and with it WebKit would drop the roles.
        const table = withRole(element("table", ""), "table");
        table.setAttribute("aria-label", "Jobs and runs");
        table.append(top, this.body);
        this.table.append(table);
    }
}

/** What the buttons of a row do. */
interface RowActions {
    openOnGithub(row: HistoryRow): void;
    openLog(row: HistoryRow): void;
    openGithubLogs(row: HistoryRow): void;
}

/** One row of the list. */
class RowView {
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

function withRole<T extends HTMLElement>(node: T, role: string): T {
    node.setAttribute("role", role);
    return node;
}

function option(value: string, label: string): HTMLOptionElement {
    const node = element("option", "", label);
    node.value = value;
    return node;
}

function labelled(text: string, select: HTMLSelectElement): HTMLLabelElement {
    const label = element("label", "", text);
    label.append(select);
    return label;
}
