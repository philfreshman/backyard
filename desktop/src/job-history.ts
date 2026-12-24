import type { GuideApi, HistoryJob, JobHistory, JobHistoryApi } from "./api";
import { element } from "./dom";
import { actionButton, paragraph } from "./guide-parts";
import {
  countText,
  durationText,
  isOutdated,
  jobName,
  jobOrigin,
  jobResult,
  NOTHING,
  type ResultGroup,
  shortCommit,
  startText,
} from "./job-history-texts";

type HistoryPageApi = JobHistoryApi & Pick<GuideApi, "openOnGithub">;

/** The value of a filter that lets everything through. */
const ALL = "";

const RESULTS: [value: ResultGroup | typeof ALL, label: string][] = [
  [ALL, "All results"],
  ["running", "Running"],
  ["passed", "Passed"],
  ["failed", "Failed"],
  ["cancelled", "Cancelled"],
  ["other", "Other"],
];

const COLUMNS = ["Job", "Branch", "Result", "Started", "Time", "GitHub"];

const TICK_MS = 1000;

/** The page with the running and past jobs of this machine. */
export class JobHistoryPage {
  private readonly error = paragraph("", "error");
  private readonly kept = paragraph("The jobs that came to this machine.", "hint");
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
  private readonly noJobs = paragraph(
    "No jobs yet. When you start a run in a linked repository, its jobs show up here as soon as they come to this machine.",
    "empty",
  );
  private readonly noMatch = element("div", "history-no-match");
  /** By job ID. They are kept, so that a change doesn't take the focus from a button. */
  private rows = new Map<number, JobRow>();
  private jobs: HistoryJob[] = [];
  private drawnAt = 0;
  private isShown = false;
  /** Counts the requests, so that a slow answer can't replace a newer one. */
  private requests = 0;
  private timer: ReturnType<typeof setInterval> | undefined;
  /** The job to put the focus on once the list is there. */
  private toReveal: number | undefined;
  private revealed: JobRow | undefined;

  constructor(
    page: HTMLElement,
    private readonly api: HistoryPageApi,
  ) {
    this.error.setAttribute("role", "alert");
    this.error.hidden = true;
    this.unreadable.hidden = true;
    this.buildFilters();
    this.buildTable();
    this.noMatch.append(
      paragraph("No jobs match.", "empty"),
      actionButton("Show all jobs", () => this.showAll()),
    );
    page.replaceChildren(
      this.header(),
      this.error,
      this.unreadable,
      this.filters,
      this.table,
      this.noJobs,
      this.noMatch,
    );
    this.draw();
    this.noJobs.hidden = true;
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
    this.toReveal = jobId;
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

  private show({ jobs, keptDays, wasUnreadable }: JobHistory): void {
    this.jobs = jobs;
    this.error.hidden = true;
    this.unreadable.hidden = !wasUnreadable;
    this.kept.textContent = `The jobs that came to this machine. Each stays in this list for ${keptDays} days.`;
    this.offerRepositories();
    this.draw();
    if (this.toReveal !== undefined) this.showRevealed(this.rows.get(this.toReveal));
  }

  private showRevealed(row: JobRow | undefined): void {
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
    const shown = this.jobs.filter((job) => this.matches(job, now));
    this.drawRows(shown, now);
    const count = countText(shown.length, this.jobs.length);
    // Screen readers read it out whenever it is set.
    if (this.count.textContent !== count) this.count.textContent = count;
    this.filters.hidden = this.jobs.length === 0;
    this.noJobs.hidden = this.jobs.length > 0;
    this.table.hidden = shown.length === 0;
    this.noMatch.hidden = shown.length > 0 || this.jobs.length === 0;
  }

  private matches(job: HistoryJob, now: number): boolean {
    const [repository, result] = [this.repository.value, this.result.value];
    return (
      (repository === ALL || job.repository === repository) &&
      (result === ALL || jobResult(job, now).group === result)
    );
  }

  /** Moves no row that stays: moving an element takes the focus from it. */
  private drawRows(jobs: HistoryJob[], now: number): void {
    const rows = new Map(jobs.map((job) => [job.jobId, this.rows.get(job.jobId) ?? this.row()]));
    for (const [jobId, row] of this.rows) if (!rows.has(jobId)) row.element.remove();
    this.rows = rows;
    jobs.forEach((job, index) => {
      const row = rows.get(job.jobId);
      if (!row) return;
      row.show(job, now);
      const inPlace = this.body.children[index] ?? null;
      if (inPlace !== row.element) this.body.insertBefore(row.element, inPlace);
    });
  }

  private row(): JobRow {
    return new JobRow(({ repository, runId, jobId }) => {
      this.api
        .openOnGithub(repository, { name: "job", runId, jobId })
        .catch((failure: unknown) => this.showError(failure));
    });
  }

  /** Keeps the time of running jobs going. Ticks can come late, as when the machine slept. */
  private tick(): void {
    const now = Date.now();
    if (this.jobs.some((job) => isOutdated(job, this.drawnAt, now))) this.draw();
  }

  private showAll(): void {
    this.repository.value = ALL;
    this.result.value = ALL;
    this.draw();
    // The button that was clicked is gone.
    this.repository.focus();
  }

  /** The chosen repository stays on offer, even if its last job just left the list. */
  private offerRepositories(): void {
    const chosen = this.repository.value;
    const names = [...new Set(this.jobs.map((job) => job.repository))];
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
    table.setAttribute("aria-label", "Jobs");
    table.append(top, this.body);
    this.table.append(table);
  }
}

/** One job of the list. */
class JobRow {
  readonly element = element("tr", "");
  private readonly name = element("span", "history-name");
  private readonly origin = element("span", "hint");
  private readonly branch = element("span", "history-branch");
  private readonly commit = element("code", "hint");
  private readonly label = element("span", "history-result");
  private readonly note = element("span", "hint");
  private readonly started = element("time", "");
  private readonly time = element("span", "history-time");
  private readonly open: HTMLButtonElement;
  private job: HistoryJob | undefined;
  private shownAt = 0;

  constructor(openJob: (job: HistoryJob) => void) {
    this.open = actionButton("Open", () => {
      if (this.job) openJob(this.job);
    });
    withRole(this.element, "row");
    const job = withRole(cell("th", "job", this.name, " ", this.origin), "rowheader");
    job.scope = "row";
    this.element.append(
      job,
      cell("td", "branch", this.branch, " ", this.commit),
      cell("td", "result", this.label, " ", this.note),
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

  show(job: HistoryJob, now: number): void {
    if (job === this.job && !isOutdated(job, this.shownAt, now)) return;
    this.job = job;
    this.shownAt = now;
    this.element.dataset.job = String(job.jobId);
    this.name.textContent = jobName(job);
    this.origin.textContent = jobOrigin(job);
    this.branch.textContent = job.branch ?? NOTHING;
    this.commit.textContent = shortCommit(job.commit);
    const { group, label, note } = jobResult(job, now);
    this.label.textContent = label;
    this.label.dataset.result = group;
    this.note.textContent = note ?? "";
    const startedAt = job.startedAt ?? job.arrivedAt;
    this.started.textContent = startText(startedAt, now);
    this.started.dateTime = new Date(startedAt).toISOString();
    this.time.textContent = durationText(job, now);
    this.open.setAttribute("aria-label", `Open ${jobName(job)} on GitHub`);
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
