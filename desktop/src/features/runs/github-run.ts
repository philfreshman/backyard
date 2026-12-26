import type { GithubJob, GithubLogApi, GuideApi, JobLogApi, RepositoryPage } from "../../api";
import { actionButton, paragraph } from "../../shared/controls";
import { element } from "../../shared/dom";
import {
    githubJobName,
    githubJobResult,
    githubJobTime,
    jobsNote,
    mayHaveLog,
} from "./github-run-texts";
import type { RunOnGithub } from "./job-history-rows";
import { JobLogPage, type LoggedJob } from "./job-log";

type RunPageApi = GithubLogApi & JobLogApi & Pick<GuideApi, "openOnGithub">;

const EXPLANATION =
    "The jobs of this run on GitHub. Backyard downloads the log of one straight from there when you open it.";
const LOADING = "Asking GitHub for the jobs of this run…";
const LOG_NOTE =
    "Backyard downloaded this log from GitHub and doesn't save it. It is gone when you open another one from GitHub or quit Backyard.";

/** Shows the jobs of a run that went to GitHub, and the log of one of them. */
export class GithubRunPage {
    readonly element = element("div", "github-run");
    private readonly overview = element("div", "job-log");
    private readonly title = element("h1", "");
    private readonly origin = element("p", "hint");
    private readonly error = paragraph("", "error");
    /** What the page is waiting for. */
    private readonly progress = paragraph("", "hint");
    private readonly note = paragraph("", "hint");
    private readonly list = element("ul", "github-jobs");
    private readonly log: JobLogPage;
    private run: RunOnGithub | undefined;
    /** The button that opened the log. */
    private opener: HTMLButtonElement | undefined;
    /** Counts what was asked for, so that a slow answer can't replace a newer one. */
    private requests = 0;
    private isShown = false;

    constructor(
        private readonly api: RunPageApi,
        private readonly onBack: () => void,
    ) {
        this.log = new JobLogPage(api, () => this.closeLog(), {
            backLabel: "All jobs of this run",
            note: LOG_NOTE,
        });
        this.error.setAttribute("role", "alert");
        this.progress.setAttribute("role", "status");
        // WebKit drops the list role of lists without bullets.
        this.list.setAttribute("role", "list");
        this.list.setAttribute("aria-label", "Jobs");
        // Only for the focus to land on.
        this.title.tabIndex = -1;
        this.overview.append(this.header(), this.error, this.progress, this.list, this.note);
        this.element.append(this.overview, this.log.element);
        this.showLog(false);
    }

    open(run: RunOnGithub): void {
        this.run = run;
        this.title.textContent = run.name;
        this.origin.textContent = run.origin;
        this.list.replaceChildren();
        this.note.textContent = "";
        this.showLog(false);
        this.title.focus();
        void this.refresh();
    }

    setShown(isShown: boolean): void {
        this.isShown = isShown;
        this.log.setShown(isShown && !this.log.element.hidden);
    }

    /** An answer that is still on its way is for nobody now. */
    close(): void {
        this.requests += 1;
        this.setShown(false);
    }

    private async refresh(): Promise<void> {
        const { run } = this;
        if (!run) return;
        await this.ask(
            LOADING,
            () => this.api.githubRunJobs(run.attempt),
            (jobs) => {
                this.list.replaceChildren(...jobs.jobs.map((job) => this.jobRow(run, job)));
                this.note.textContent = jobsNote(jobs);
            },
        );
    }

    private async openLog(run: RunOnGithub, job: GithubJob, opener: HTMLButtonElement) {
        await this.ask(
            `Downloading the log of ${githubJobName(job)} from GitHub…`,
            () => this.api.openGithubLog(run.attempt.repository, job.jobId),
            () => {
                this.opener = opener;
                this.showLog(true);
                this.log.open(loggedJob(run, job), job.jobId);
                this.log.setShown(this.isShown);
            },
        );
    }

    /** Says what it waits for, and why it failed. Only the newest question gets its answer. */
    private async ask<T>(
        progress: string,
        question: () => Promise<T>,
        onAnswer: (answer: T) => void,
    ): Promise<void> {
        this.requests += 1;
        const request = this.requests;
        this.error.hidden = true;
        this.progress.textContent = progress;
        try {
            const answer = await question();
            if (request !== this.requests) return;
            this.progress.textContent = "";
            onAnswer(answer);
        } catch (failure) {
            if (request !== this.requests) return;
            this.progress.textContent = "";
            this.showError(failure);
        }
    }

    private closeLog(): void {
        this.log.setShown(false);
        this.showLog(false);
        this.opener?.focus();
    }

    private showLog(isShown: boolean): void {
        this.log.element.hidden = !isShown;
        this.overview.hidden = isShown;
    }

    private showError(failure: unknown): void {
        this.error.textContent = String(failure);
        this.error.hidden = false;
    }

    private jobRow(run: RunOnGithub, job: GithubJob): HTMLElement {
        const name = githubJobName(job);
        const { group, label } = githubJobResult(job);
        const result = element("span", "history-result", label);
        result.dataset.result = group;
        const actions = element("span", "github-job-actions");
        if (mayHaveLog(job)) {
            const log = actionButton("Log", () => void this.openLog(run, job, log));
            log.setAttribute("aria-label", `Log of ${name}`);
            actions.append(log);
        }
        const open = actionButton("Open", () => this.openOnGithub(run, jobPage(run, job)));
        open.setAttribute("aria-label", `Open ${name} on GitHub`);
        actions.append(open);
        const row = element("li", "");
        row.append(
            element("span", "history-name", name),
            result,
            element("span", "history-time", githubJobTime(job)),
            actions,
        );
        return row;
    }

    private header(): HTMLElement {
        const text = element("div", "");
        text.append(this.title, this.origin, paragraph(EXPLANATION, "hint"));
        const actions = element("div", "actions");
        actions.append(
            actionButton("Refresh", () => void this.refresh()),
            actionButton("Open on GitHub", () => {
                const { run } = this;
                if (run) this.openOnGithub(run, { name: "run", runId: run.attempt.runId });
            }),
        );
        const header = element("header", "");
        header.append(text, actions);
        const top = element("div", "job-log-top");
        top.append(
            actionButton("All runs", () => this.onBack()),
            header,
        );
        return top;
    }

    private openOnGithub({ attempt }: RunOnGithub, page: RepositoryPage): void {
        this.api
            .openOnGithub(attempt.repository, page)
            .catch((failure: unknown) => this.showError(failure));
    }
}

const jobPage = ({ attempt }: RunOnGithub, { jobId }: GithubJob): RepositoryPage => ({
    name: "job",
    runId: attempt.runId,
    jobId,
});

const loggedJob = (run: RunOnGithub, job: GithubJob): LoggedJob => ({
    name: githubJobName(job),
    origin: `${run.origin} · on GitHub`,
    repository: run.attempt.repository,
    page: jobPage(run, job),
    result: () => githubJobResult(job),
    time: () => githubJobTime(job),
});
