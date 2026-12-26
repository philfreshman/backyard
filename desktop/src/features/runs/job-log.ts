import type { GuideApi, JobLog, JobLogApi, LogPlace, LogStep } from "../../api";
import { actionButton, paragraph } from "../../shared/controls";
import { element } from "../../shared/dom";
import { Poller } from "../../shared/polling";
import { FailureSummaryCard } from "./failure-summary";
import type { HistoryRow } from "./job-history-rows";
import type { ResultGroup } from "./job-history-texts";
import {
    logNote,
    missingLinesText,
    newLinesText,
    noLinesText,
    STATE_GROUPS,
    STATE_LABELS,
    stepName,
    stepTime,
} from "./job-log-texts";
import { LogSearch } from "./log-search";
import { LogView } from "./log-view";

/** What the page shows of the job around its log. */
export type LoggedJob = Pick<
    HistoryRow,
    "name" | "origin" | "repository" | "page" | "result" | "time"
>;

/** What depends on where the logs of a page come from. */
export interface LogSource {
    /** Names the page that the user came from. */
    backLabel: string;
    /** Says where the log is kept. */
    note: string;
}

type LogPageApi = JobLogApi & Pick<GuideApi, "openOnGithub">;

const POLL_MS = 1000;

/** So many lines before a line that the user is led to come with it. */
const LINES_BEFORE = 1000;

const SECRETS_NOTE = "Secrets show as ***, hidden by the runner in the same way as on GitHub.";

export const LOCAL_LOGS: LogSource = {
    backLabel: "All runs",
    note: "Backyard keeps logs only on this machine. Settings › Saved logs says for how long.",
};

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
    private readonly missing = paragraph("", "hint");
    private readonly later = actionButton("Show later lines", () => void this.showLater());
    private readonly exportButton = actionButton("Export all steps", () => void this.export());
    /** What became of copying or exporting. */
    private readonly outcome = paragraph("", "hint");
    private readonly view = new LogView(() => this.onFollow());
    private readonly search: LogSearch;
    private readonly failure: FailureSummaryCard;
    private readonly poller = new Poller(() => this.refresh(), { delays: [POLL_MS] });
    private stepViews: StepView[] = [];
    private row: LoggedJob | undefined;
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
    /** Counts where the user wants to go, so that a slow way to a line can't end there afterwards. */
    private jumps = 0;
    private isExporting = false;

    constructor(
        private readonly api: LogPageApi,
        private readonly onBack: () => void,
        private readonly source: LogSource,
    ) {
        this.error.setAttribute("role", "alert");
        // WebKit drops the list role of lists without bullets.
        this.steps.setAttribute("role", "list");
        this.steps.setAttribute("aria-label", "Steps");
        // Only for the focus to land on.
        this.title.tabIndex = -1;
        // Says so when the log goes on to the next step.
        this.stepTitle.setAttribute("role", "status");
        this.outcome.setAttribute("role", "status");
        this.search = new LogSearch(api, {
            shownStep: () => this.shownStep,
            goTo: (place) => this.goToLine(place),
            mark: (pattern) => this.view.mark(pattern),
            showError: (failure) => this.showError(failure),
        });
        this.failure = new FailureSummaryCard(api, {
            attempt: (action) => this.attempt(action),
            showError: (failure) => this.showError(failure),
        });
        this.panes.append(this.search.element, this.steps, this.logPane());
        this.element.append(
            this.header(),
            this.error,
            this.outcome,
            this.note,
            this.failure.element,
            this.panes,
        );
        document.addEventListener("keydown", (event) => this.onKey(event));
    }

    /** Opens the log of the job in this row. */
    open(row: LoggedJob, jobId: number): void {
        this.jobId = jobId;
        // An answer about the job before may still be on its way.
        this.requests += 1;
        this.log = undefined;
        this.shownStep = null;
        this.stepViews = [];
        this.steps.replaceChildren();
        this.error.hidden = true;
        this.note.hidden = true;
        this.showPanes(false);
        this.view.clear("Log");
        this.goesOn = true;
        this.view.follow();
        this.jumps += 1;
        this.outcome.textContent = "";
        this.search.open(jobId);
        this.failure.open(jobId);
        this.showRow(row, Date.now());
        this.title.focus();
    }

    /** The job may have ended since. */
    showRow(row: LoggedJob, now: number): void {
        this.row = row;
        const { group, label } = row.result(now);
        this.title.textContent = row.name;
        this.origin.textContent = row.origin;
        this.result.textContent = label;
        this.result.dataset.result = group;
        this.time.textContent = row.time(now);
        this.refreshFailure(group);
    }

    /** While the job runs, its log is what matters. */
    private refreshFailure(result: ResultGroup): void {
        if (this.log?.state === "ended") void this.failure.refresh(this.log, result);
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

    private showPanes(isThere: boolean): void {
        this.panes.hidden = !isThere;
        this.exportButton.hidden = !isThere;
    }

    private async show(log: JobLog): Promise<void> {
        const mayHaveChanged = this.log?.state !== "ended";
        this.log = log;
        this.error.hidden = true;
        const note = logNote(log);
        this.note.textContent = note;
        this.note.hidden = note === "";
        this.showPanes(log.steps.length > 0);
        if (log.shown) {
            if (this.shownStep === null) this.changeStep(log.shown.step);
            this.oldest = log.shown.oldest;
            this.view.show(log.shown, log.shown.newest);
            const step = this.shown();
            if (step) this.view.explainEmpty(noLinesText(step));
        }
        this.draw();
        if (this.row) this.refreshFailure(this.row.result(Date.now()).group);
        if (mayHaveChanged) void this.search.refresh();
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
        this.jumps += 1;
        this.goesOn = step === this.log?.current;
        this.view.follow();
        if (step === this.shownStep && !this.view.hasLater) this.draw();
        else void this.goTo(step);
    }

    /** Leads the user to a line, also in another step or before the lines that are here. */
    private async goToLine({ step, line }: LogPlace): Promise<void> {
        this.jumps += 1;
        const jump = this.jumps;
        this.goesOn = false;
        this.view.stopFollowing();
        if (step !== this.shownStep) await this.goTo(step);
        if (jump !== this.jumps) return;
        if (!this.view.has(line)) {
            const from = Math.max(0, line - LINES_BEFORE);
            const part = await this.api.logLinesFrom(this.jobId, step, from);
            if (jump !== this.jumps || step !== this.shownStep) return;
            this.oldest = part.oldest;
            this.view.showPart(part);
        }
        this.view.reveal(line);
        this.seenEnd = this.view.end;
        this.draw();
    }

    /** The browser's own search doesn't know the lines that aren't here. */
    private onKey(event: KeyboardEvent): void {
        const hasModifier = (event.metaKey || event.ctrlKey) && !event.altKey && !event.shiftKey;
        if (!hasModifier || event.key.toLowerCase() !== "f") return;
        if (!this.panes.isConnected || this.panes.closest("[hidden]")) return;
        event.preventDefault();
        this.search.focus();
    }

    private followAgain(): void {
        this.jumps += 1;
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

    private async showLater(): Promise<void> {
        const [jobId, step, from] = [this.jobId, this.shownStep, this.view.next];
        if (step === null || from === null) return;
        try {
            const part = await this.api.logLinesFrom(jobId, step, from);
            if (jobId !== this.jobId || step !== this.shownStep) return;
            // Without a gap, or else after the lines that the app had to let go of in the meantime.
            if (part.first === from) this.view.showLater(part);
            else this.view.showPart(part);
            this.oldest = part.oldest;
        } catch (failure) {
            this.showError(failure);
        }
        this.draw();
        if (this.later.hidden) this.view.element.focus();
    }

    private async copyStep(): Promise<void> {
        const [step, shown] = [this.shownStep, this.shown()];
        if (step === null || !shown) return;
        await this.attempt(async () => {
            await this.api.copyLogStep(this.jobId, step);
            return `Copied the step ${stepName(shown)}.`;
        });
    }

    private async export(): Promise<void> {
        // The window for saving doesn't block this one on every system.
        if (this.isExporting) return;
        this.isExporting = true;
        await this.attempt(async () => {
            const file = await this.api.exportLog(this.jobId);
            return file === null ? "" : `Saved all steps as ${file}.`;
        });
        this.isExporting = false;
    }

    /** Does something with the log and says how it went, unless another log is open by then. */
    private async attempt(action: () => Promise<string>): Promise<void> {
        const { jobId } = this;
        this.error.hidden = true;
        this.outcome.textContent = "";
        try {
            const outcome = await action();
            if (jobId === this.jobId) this.outcome.textContent = outcome;
        } catch (failure) {
            if (jobId === this.jobId) this.showError(failure);
        }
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
        this.missing.textContent = missingLinesText(this.oldest);
        this.missing.hidden = this.missing.textContent === "";
        this.later.hidden = !this.view.hasLater;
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
        const actions = element("div", "actions");
        actions.append(
            this.exportButton,
            actionButton("Open on GitHub", () => this.openOnGithub()),
        );
        header.append(text, actions);
        const top = element("div", "job-log-top");
        top.append(
            actionButton(this.source.backLabel, () => this.onBack()),
            header,
        );
        return top;
    }

    private logPane(): HTMLElement {
        const top = element("div", "job-log-bar");
        const copy = actionButton("Copy this step", () => void this.copyStep());
        top.append(this.stepTitle, this.newLines, this.follow, this.earlier, copy);
        const pane = element("section", "job-log-pane");
        pane.append(
            top,
            this.missing,
            this.view.element,
            this.later,
            paragraph(`${SECRETS_NOTE} ${this.source.note}`, "hint"),
        );
        return pane;
    }

    private openOnGithub(): void {
        if (!this.row) return;
        const { repository, page } = this.row;
        this.api
            .openOnGithub(repository, page)
            .catch((failure: unknown) => this.showError(failure));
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
