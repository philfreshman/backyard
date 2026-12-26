import { vi } from "vitest";
import { JobHistoryPage } from "../../src/features/runs/job-history";
import { FakeJobHistory, pastJob } from "./job-history";
import { FakeJobLogs } from "./job-log";

const LINE_HEIGHT = 20;
const BOX_HEIGHT = 200;

/** The ID of the job whose log is open. */
export const JOB = 9001;

/** The runs page with the log of one job, as a user finds it. */
export class OpenLog {
    readonly logs = new FakeJobLogs();
    readonly root = document.createElement("main");
    private readonly page: JobHistoryPage;

    constructor() {
        giveLogsAHeight();
        const history = new FakeJobHistory();
        history.history.jobs = [pastJob(JOB)];
        this.logs.jobIds = [JOB];
        this.logs.state = "ended";
        document.body.replaceChildren(this.root);
        const api = { ...history.api, ...this.logs.api, openOnGithub: vi.fn(async () => {}) };
        this.page = new JobHistoryPage(this.root, api, () => {});
    }

    async open(): Promise<void> {
        this.page.setShown(true);
        await settle();
        await this.click("Log of test");
    }

    async click(name: string): Promise<void> {
        const found = this.button(name);
        if (!found) throw new Error(`no button ${name}`);
        found.click();
        await settle();
    }

    button(name: string): HTMLButtonElement | undefined {
        return [...this.root.querySelectorAll("button")].find(
            (b) => (b.getAttribute("aria-label") ?? textOf(b)) === name && isVisible(b),
        );
    }

    get box(): HTMLElement {
        return this.root.querySelector<HTMLElement>(".log") as HTMLElement;
    }

    lines(): (string | null)[] {
        return [...this.box.querySelectorAll(".log-line")].map((line) => line.textContent);
    }

    /** The line that the page points at. */
    get currentLine(): string | null | undefined {
        return this.box.querySelector('[aria-current="true"]')?.textContent;
    }

    get chosenStep(): string | undefined {
        return textOf(this.root.querySelector('.job-log-steps [aria-current="true"]'));
    }

    get text(): string | undefined {
        return textOf(this.root.querySelector(".job-log"));
    }
}

export const settle = () => vi.advanceTimersByTimeAsync(0);
export const textOf = (node: Element | null | undefined) =>
    node?.textContent?.replace(/\s+/g, " ").trim();
export const isVisible = (node: Element) => node.closest("[hidden]") === null;
export const numbers = (from: number, to: number) =>
    Array.from({ length: to - from }, (_, index) => `line ${from + index}`);

/** The test's DOM has no layout: every line gets the same height. */
function giveLogsAHeight(): void {
    vi.spyOn(HTMLElement.prototype, "scrollHeight", "get").mockImplementation(function (
        this: HTMLElement,
    ) {
        return this.hidden ? 0 : this.querySelectorAll(".log-line").length * LINE_HEIGHT;
    });
    vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockReturnValue(BOX_HEIGHT);
}
