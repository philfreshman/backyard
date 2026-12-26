// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { JobHistoryPage } from "../src/features/runs/job-history";
import { FakeJobHistory, pastJob } from "./support/job-history";
import { FakeJobLogs } from "./support/job-log";
import { isVisible, settle, textOf } from "./support/open-log";

const FAILED = 9001;
const OTHER = 7;
const TEXT = "This GitHub Actions job failed.\n\nFailed step: Test\n\n1 <b>failed</b>\n";

let history: FakeJobHistory;
let logs: FakeJobLogs;
let root: HTMLElement;

const ended = (conclusion: string | null) =>
    ({ state: { name: "finished", conclusion }, endedAt: Date.now() }) as const;

beforeEach(async () => {
    vi.useFakeTimers({ now: new Date("2026-12-24T12:00:00") });
    history = new FakeJobHistory();
    history.history.jobs = [
        pastJob(FAILED, { name: "broken", ...ended("failure") }),
        pastJob(OTHER, { name: "other" }),
    ];
    logs = new FakeJobLogs();
    logs.jobIds = [FAILED, OTHER];
    logs.state = "ended";
    logs.start("Build", ["built"]).state = "succeeded";
    logs.start("Test", ["1 failed"]).state = "failed";
    logs.failure = { step: 1, text: TEXT };
    root = document.createElement("main");
    document.body.replaceChildren(root);
    const api = { ...history.api, ...logs.api, openOnGithub: vi.fn(async () => {}) };
    const page = new JobHistoryPage(root, api, () => {});
    await page.listen();
    page.setShown(true);
    await settle();
});

afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
});

const card = () => root.querySelector<HTMLElement>(".job-failure") as HTMLElement;
const title = () => textOf(card().querySelector("h2"));
const shownText = () => card().querySelector("pre")?.textContent;

async function click(name: string) {
    const button = [...root.querySelectorAll("button")].find(
        (b) => (b.getAttribute("aria-label") ?? textOf(b)) === name && isVisible(b),
    );
    if (!button) throw new Error(`no button ${name}`);
    button.click();
    await settle();
}

/** The next answer about a failure waits until the returned function is called. */
function holdNextAnswer(): () => void {
    let answer = () => {};
    const { failure } = logs;
    logs.api.failureSummary.mockImplementationOnce(
        () => new Promise((resolve) => (answer = () => resolve(failure))),
    );
    return () => answer();
}

describe("a job that failed", () => {
    it("opens with the failed step and its last lines above the whole log", async () => {
        await click("Log of broken");

        expect(isVisible(card())).toBe(true);
        expect(title()).toBe("Failed step: Test");
        expect(shownText()).toBe(TEXT);
        const panes = root.querySelector(".job-log-panes") as HTMLElement;
        expect(isVisible(panes)).toBe(true);
        expect(card().compareDocumentPosition(panes)).toBe(Node.DOCUMENT_POSITION_FOLLOWING);
    });

    it("copies exactly the text that it shows", async () => {
        await click("Log of broken");
        // What the app would say now doesn't matter.
        logs.failure = { step: 0, text: "something else" };

        await click("Copy for an AI assistant");

        expect(logs.api.copyFailureSummary).toHaveBeenCalledExactlyOnceWith(TEXT);
        expect(textOf(root.querySelector(".job-log"))).toContain("Copied the summary");
    });

    it("says why the text couldn't be copied", async () => {
        logs.api.copyFailureSummary.mockRejectedValue("The summary couldn't be copied: busy");
        await click("Log of broken");

        await click("Copy for an AI assistant");

        const alert = root.querySelector('.job-log > [role="alert"]') as HTMLElement;
        expect(isVisible(alert)).toBe(true);
        expect(textOf(alert)).toBe("The summary couldn't be copied: busy");
    });

    it("says so if the log doesn't tell which step failed", async () => {
        logs.failure = { step: null, text: "Failed step: unknown\n" };

        await click("Log of broken");

        expect(title()).toBe("This job failed, but its log doesn't say in which step");
        expect(shownText()).toBe("Failed step: unknown\n");
    });

    it("keeps its log if the summary can't be read", async () => {
        logs.api.failureSummary.mockRejectedValue("the file is damaged");

        await click("Log of broken");

        expect(isVisible(card())).toBe(false);
        expect(textOf(root.querySelector('.job-log > [role="alert"]'))).toBe("the file is damaged");
        expect(textOf(root.querySelector(".log"))).toBe("1 failed");
    });
});

describe("the summary", () => {
    it("is missing if the job didn't fail", async () => {
        logs.failure = null;

        await click("Log of other");

        expect(isVisible(card())).toBe(false);
    });

    it("comes when the job is over, and again when GitHub says how it went", async () => {
        const summary = logs.failure;
        logs.failure = null;
        logs.state = "following";
        history.report([pastJob(FAILED, { name: "broken", state: { name: "running" } })]);
        await settle();
        await click("Log of broken");
        expect(logs.api.failureSummary).not.toHaveBeenCalled();

        logs.state = "ended";
        history.report([pastJob(FAILED, { name: "broken", ...ended(null) })]);
        await vi.advanceTimersByTimeAsync(1000);
        expect(logs.api.failureSummary).toHaveBeenCalledOnce();
        expect(isVisible(card())).toBe(false);

        logs.failure = summary;
        history.report([pastJob(FAILED, { name: "broken", ...ended("failure") })]);
        await settle();
        expect(title()).toBe("Failed step: Test");
        await vi.advanceTimersByTimeAsync(5000);
        expect(logs.api.failureSummary).toHaveBeenCalledTimes(2);
    });

    it("of one job doesn't show up late in the log of another", async () => {
        const arrive = holdNextAnswer();
        await click("Log of broken");
        await click("All runs");
        logs.failure = null;
        await click("Log of other");

        arrive();
        await settle();

        expect(isVisible(card())).toBe(false);
    });

    it("goes when another log opens", async () => {
        await click("Log of broken");
        await click("All runs");
        holdNextAnswer();

        await click("Log of other");

        expect(isVisible(card())).toBe(false);
    });
});
