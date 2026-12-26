import type { FailureSummary, JobLog, JobLogApi } from "../../api";
import { actionButton, paragraph } from "../../shared/controls";
import { element } from "../../shared/dom";
import type { ResultGroup } from "./job-history-texts";
import { stepName } from "./job-log-texts";

type SummaryApi = Pick<JobLogApi, "failureSummary" | "copyFailureSummary">;

/** What the summary needs of the page around it. */
export interface SummarizedPage {
    /** Does something and shows the text that it returns, or why it failed. */
    attempt(action: () => Promise<string>): Promise<void>;
    showError(failure: unknown): void;
}

const LABEL = "Summary of the failure";
const STEP_UNKNOWN = "This job failed, but its log doesn't say in which step";
const EXPLANATION =
    "The button copies exactly this text. GitHub's runner writes *** for a secret, and Backyard writes [hidden] for what is or looks like one. Please read it before you share it: a secret that nobody recognized can still be in it.";

/** Says first what went wrong in a job that failed, as text to give to somebody else. */
export class FailureSummaryCard {
    readonly element = element("section", "job-failure");
    private readonly title = element("h2", "");
    private readonly text = element("pre", "");
    private jobId = 0;
    /** The result of the job when the app was last asked. */
    private askedFor: ResultGroup | undefined;
    /** Counts the requests, so that a slow answer can't be taken for a newer one. */
    private requests = 0;

    constructor(
        private readonly api: SummaryApi,
        private readonly page: SummarizedPage,
    ) {
        this.element.setAttribute("aria-label", LABEL);
        // It scrolls, which also has to work with the keyboard.
        this.text.tabIndex = 0;
        this.text.setAttribute("role", "region");
        this.text.setAttribute("aria-label", "Text to copy");
        const top = element("div", "job-failure-bar");
        top.append(
            this.title,
            actionButton("Copy for an AI assistant", () => void this.copy(), "primary"),
        );
        this.element.append(top, this.text, paragraph(EXPLANATION, "hint"));
        this.element.hidden = true;
    }

    /** Begins with another job. */
    open(jobId: number): void {
        this.jobId = jobId;
        this.requests += 1;
        this.askedFor = undefined;
        this.element.hidden = true;
    }

    /** The job is over. GitHub may say only later how it went, so its result can still change. */
    async refresh(log: JobLog, result: ResultGroup): Promise<void> {
        if (result === this.askedFor) return;
        this.askedFor = result;
        this.requests += 1;
        const request = this.requests;
        try {
            const summary = await this.api.failureSummary(this.jobId);
            if (request === this.requests) this.show(summary, log);
        } catch (failure) {
            if (request === this.requests) this.page.showError(failure);
        }
    }

    private show(summary: FailureSummary | null, log: JobLog): void {
        this.element.hidden = summary === null;
        if (summary === null) return;
        const step = summary.step === null ? undefined : log.steps[summary.step];
        this.title.textContent = step ? `Failed step: ${stepName(step)}` : STEP_UNKNOWN;
        this.text.textContent = summary.text;
        // The last lines matter most.
        this.text.scrollTop = this.text.scrollHeight;
    }

    private async copy(): Promise<void> {
        const text = this.text.textContent;
        await this.page.attempt(async () => {
            await this.api.copyFailureSummary(text);
            return "Copied the summary of the failure.";
        });
    }
}
