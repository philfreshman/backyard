import type { GuideApi, JobLog, JobLogApi, LogStep } from "./api";
import { element } from "./dom";
import { actionButton, paragraph } from "./guide-parts";
import type { HistoryRow } from "./job-history-rows";
import {
  logNote,
  newLinesText,
  noLinesText,
  STATE_GROUPS,
  STATE_LABELS,
  stepName,
  stepTime,
} from "./job-log-texts";
import { LogView } from "./log-view";
import { Poller } from "./polling";

type LogPageApi = JobLogApi & Pick<GuideApi, "openOnGithub">;

const POLL_MS = 1000;

const SECRETS_NOTE = "Secrets show as ***, hidden by the runner in the same way as on GitHub.";

/** Shows the steps of a job and the log of one of them, while the job runs and for a while after. */
export class JobLogPage {
  readonly element = element("div", "job-log");
  private readonly title = element("h1", "");
  private readonly origin = element("p", "hint");
  private readonly result = element("span", "history-result");
  private readonly time = element("span", "history-time");
  private readonly error = paragraph("", "error");
  private readonly note = paragraph("", "empty");
  private readonly panes = element("div", "job-log-panes");
  private readonly steps = element("ol", "job-log-steps");
  private readonly stepTitle = element("h2", "");
  private readonly newLines = element("span", "hint");
  private readonly earlier = actionButton("Show earlier lines", () => void this.showEarlier());
  private readonly follow = actionButton("Follow the log", () => this.followAgain());
  private readonly view = new LogView(() => this.onFollow());
  private readonly poller = new Poller(() => this.refresh(), { delays: [POLL_MS] });
  private stepViews: StepView[] = [];
  private row: HistoryRow | undefined;
  private jobId = 0;
  private log: JobLog | undefined;
  private shownStep: number | null = null;
  /** Whether to go on with the next step, as long as the user stays at the newest line. */
  private goesOn = true;
  /** Counts the requests, so that a slow answer can't be taken for a newer one. */
  private requests = 0;
  /** The oldest line of the step that can still be asked for. */
  private oldest = 0;
  /** Where the log ended when the user stopped following it. */
  private seenEnd = 0;

  constructor(
    private readonly api: LogPageApi,
    private readonly onBack: () => void,
  ) {
    this.error.setAttribute("role", "alert");
    // WebKit drops the list role of lists without bullets.
    this.steps.setAttribute("role", "list");
    this.steps.setAttribute("aria-label", "Steps");
    // Only for the focus to land on.
    this.title.tabIndex = -1;
    // Says so when the log goes on to the next step.
    this.stepTitle.setAttribute("role", "status");
    this.panes.append(this.steps, this.logPane());
    this.element.append(this.header(), this.error, this.note, this.panes);
  }

  /** Opens the log of the job in this row. */
  open(row: HistoryRow, jobId: number): void {
    this.jobId = jobId;
    // An answer about the job before may still be on its way.
    this.requests += 1;
    this.log = undefined;
    this.shownStep = null;
    this.stepViews = [];
    this.steps.replaceChildren();
    this.error.hidden = true;
    this.note.hidden = true;
    this.panes.hidden = true;
    this.view.clear("Log");
    this.goesOn = true;
    this.view.follow();
    this.showRow(row, Date.now());
    this.title.focus();
  }

  /** The job may have ended since. */
  showRow(row: HistoryRow, now: number): void {
    this.row = row;
    const { group, label } = row.result(now);
    this.title.textContent = row.name;
    this.origin.textContent = row.origin;
    this.result.textContent = label;
    this.result.dataset.result = group;
    this.time.textContent = row.time(now);
  }

  setShown(isShown: boolean): void {
    this.poller.setActive(isShown && this.log?.state !== "ended");
  }

  private async refresh(): Promise<void> {
    this.requests += 1;
    const request = this.requests;
    const wanted = { step: this.shownStep, from: this.view.next };
    try {
      const log = await this.api.jobLog(this.jobId, wanted);
      if (request === this.requests) await this.show(log);
    } catch (failure) {
      if (request !== this.requests) return;
      this.showError(failure);
      this.poller.setActive(false);
    }
  }

  private async show(log: JobLog): Promise<void> {
    this.log = log;
    this.error.hidden = true;
    const note = logNote(log);
    this.note.textContent = note;
    this.note.hidden = note === "";
    this.panes.hidden = log.steps.length === 0;
    if (log.shown) {
      if (this.shownStep === null) this.changeStep(log.shown.step);
      this.oldest = log.shown.oldest;
      this.view.show(log.shown, log.shown.newest);
      const step = this.shown();
      if (step) this.view.explainEmpty(noLinesText(step));
    }
    this.draw();
    const isElsewhere = log.current !== null && log.current !== this.shownStep;
    if (this.isFollowing && isElsewhere) return this.goTo(log.current);
    if (log.state === "ended") this.poller.setActive(false);
  }

  /** Shows another step from now on. */
  private async goTo(step: number | null): Promise<void> {
    this.changeStep(step);
    this.draw();
    await this.refresh();
  }

  private changeStep(step: number | null): void {
    this.shownStep = step;
    this.oldest = 0;
    const shown = this.shown();
    this.view.clear(shown ? `Log of ${stepName(shown)}` : "Log");
    this.seenEnd = 0;
  }

  private shown(): LogStep | undefined {
    return this.shownStep === null ? undefined : this.log?.steps[this.shownStep];
  }

  private get isFollowing(): boolean {
    return this.goesOn && this.view.isFollowing;
  }

  /** The current step is followed. Another one stays until the user goes on. */
  private choose(step: number): void {
    this.goesOn = step === this.log?.current;
    this.view.follow();
    if (step === this.shownStep) this.draw();
    else void this.goTo(step);
  }

  private followAgain(): void {
    this.goesOn = true;
    this.view.follow();
    // The button is gone now.
    this.view.element.focus();
    void this.goToCurrent();
  }

  private async goToCurrent(): Promise<void> {
    const current = this.log?.current ?? this.shownStep;
    if (current === this.shownStep) await this.refresh();
    else await this.goTo(current);
  }

  private onFollow(): void {
    this.seenEnd = this.view.end;
    this.draw();
  }

  private async showEarlier(): Promise<void> {
    const [jobId, step] = [this.jobId, this.shownStep];
    if (step === null) return;
    this.view.stopFollowing();
    try {
      const lines = await this.api.earlierLogLines(jobId, step, this.view.begin);
      if (jobId !== this.jobId || step !== this.shownStep) return;
      this.oldest = lines.oldest;
      this.view.showEarlier(lines);
    } catch (failure) {
      this.showError(failure);
    }
    this.draw();
    if (this.earlier.hidden) this.view.element.focus();
  }

  private showError(failure: unknown): void {
    this.error.textContent = String(failure);
    this.error.hidden = false;
  }

  private draw(): void {
    this.drawSteps();
    const step = this.shown();
    if (!step) return;
    const title = `${stepName(step)} · ${STATE_LABELS[step.state]}`;
    // Screen readers read it out whenever it is set.
    if (this.stepTitle.textContent !== title) this.stepTitle.textContent = title;
    this.earlier.hidden = this.view.isEmpty || this.view.begin <= this.oldest;
    const isOver = this.log?.state === "ended";
    this.follow.hidden = this.isFollowing || isOver;
    this.newLines.textContent = this.view.isFollowing
      ? ""
      : newLinesText(this.view.end - this.seenEnd);
  }

  private drawSteps(): void {
    const now = Date.now();
    const steps = this.log?.steps ?? [];
    for (let index = this.stepViews.length; index < steps.length; index += 1) {
      const view = new StepView(() => this.choose(index));
      this.stepViews.push(view);
      this.steps.append(view.element);
    }
    this.stepViews.forEach((view, index) => {
      const step = steps[index];
      if (step) view.show(step, index === this.shownStep, now);
    });
  }

  private header(): HTMLElement {
    const text = element("div", "");
    const state = element("p", "job-log-state");
    state.append(this.result, " ", this.time);
    text.append(this.title, this.origin, state);
    const header = element("header", "");
    header.append(
      text,
      actionButton("Open on GitHub", () => this.openOnGithub()),
    );
    const top = element("div", "job-log-top");
    top.append(
      actionButton("All runs", () => this.onBack()),
      header,
    );
    return top;
  }

  private logPane(): HTMLElement {
    const top = element("div", "job-log-bar");
    top.append(this.stepTitle, this.newLines, this.follow, this.earlier);
    const pane = element("section", "job-log-pane");
    pane.append(top, this.view.element, paragraph(SECRETS_NOTE, "hint"));
    return pane;
  }

  private openOnGithub(): void {
    if (!this.row) return;
    const { repository, page } = this.row;
    this.api.openOnGithub(repository, page).catch((failure: unknown) => this.showError(failure));
  }
}

/** A step in the list, which shows its log. It is kept, so that the focus stays on it. */
class StepView {
  readonly element = element("li", "");
  private readonly name = element("span", "job-log-step-name");
  private readonly state = element("span", "history-result");
  private readonly time = element("span", "history-time");
  private readonly button: HTMLButtonElement;

  constructor(onChoose: () => void) {
    this.button = actionButton("", onChoose);
    this.button.className = "job-log-step";
    this.button.append(this.name, " ", this.state, " ", this.time);
    this.element.append(this.button);
  }

  show(step: LogStep, isChosen: boolean, now: number): void {
    this.name.textContent = stepName(step);
    this.state.textContent = STATE_LABELS[step.state];
    this.state.dataset.result = STATE_GROUPS[step.state];
    this.time.textContent = stepTime(step, now);
    if (isChosen) this.button.setAttribute("aria-current", "true");
    else this.button.removeAttribute("aria-current");
  }
}
