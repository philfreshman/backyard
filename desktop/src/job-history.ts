import type { GuideApi, JobHistory, JobHistoryApi } from "./api";
import { CannotAskNotice, type CannotAsk } from "./cannot-ask";
import { element } from "./dom";
import { actionButton, paragraph } from "./guide-parts";
import { historyRows, type HistoryRow, jobKey } from "./job-history-rows";
import { countText, type JobResult, type ResultGroup, startText } from "./job-history-texts";

type HistoryPageApi = JobHistoryApi & Pick<GuideApi, "openOnGithub">;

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
export class JobHistoryPage {
  private readonly error = paragraph("", "error");
  private readonly kept = paragraph(LISTED, "hint");
  private readonly unreadable = paragraph(
    "The earlier list couldn't be read, so a new one began. The old file is still in Backyard's data folder, as jobs.unreadable.json.",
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
    this.error.setAttribute("role", "alert");
    this.error.hidden = true;
    this.unreadable.hidden = true;
    this.buildFilters();
    this.buildTable();
    this.noMatch.append(
      paragraph("Nothing matches.", "empty"),
      actionButton("Show all", () => this.showAll()),
    );
    page.replaceChildren(
      this.header(),
      this.error,
      this.unreadable,
      this.cannotAsk.element,
      this.filters,
      this.table,
      this.nothingYet,
      this.noMatch,
    );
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
  }

  /** Shows the workflows whose runs never get into this list. */
  showCannotAsk(workflows: CannotAsk[]): void {
    this.cannotAsk.show(workflows);
  }

  private async refresh(): Promise<void> {
    this.requests += 1;
    const request = this.requests;
    try {
      const history = await this.api.jobHistory();
      if (request === this.requests) this.show(history);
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
    row?.focus();
  }

  private showError(failure: unknown): void {
    this.error.textContent = String(failure);
    this.error.hidden = false;
  }

  private draw(): void {
    const now = Date.now();
    this.drawnAt = now;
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
      const inPlace = this.body.children[index] ?? null;
      if (inPlace !== view.element) this.body.insertBefore(view.element, inPlace);
    });
  }

  private view(): RowView {
    return new RowView(({ repository, page }) => {
      this.api.openOnGithub(repository, page).catch((failure: unknown) => this.showError(failure));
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
  private row: HistoryRow | undefined;
  private shownAt = 0;

  constructor(openRow: (row: HistoryRow) => void) {
    this.open = actionButton("Open", () => {
      if (this.row) openRow(this.row);
    });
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
      cell("td", "github", this.open),
    );
  }

  /** Not only by its focus, which doesn't show while another window is in front. */
  setRevealed(isRevealed: boolean): void {
    if (isRevealed) this.element.setAttribute("aria-current", "true");
    else this.element.removeAttribute("aria-current");
  }

  focus(): void {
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
    this.fixTitle.setAttribute("aria-label", `What you can do about ${row.name}`);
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
