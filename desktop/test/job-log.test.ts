// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { JobHistoryPage } from "../src/features/runs/job-history";
import { FakeJobHistory, githubRun, pastJob } from "./support/job-history";
import { FakeJobLogs } from "./support/job-log";

const NOW = new Date("2026-12-24T12:00:00");
const JOB = 9001;
const LINE_HEIGHT = 20;
const BOX_HEIGHT = 200;

let history: FakeJobHistory;
let logs: FakeJobLogs;
let openOnGithub: ReturnType<typeof vi.fn<(...args: unknown[]) => Promise<void>>>;
let root: HTMLElement;
let page: JobHistoryPage;

beforeEach(async () => {
    vi.useFakeTimers({ now: NOW });
    giveLogsAHeight();
    history = new FakeJobHistory();
    logs = new FakeJobLogs();
    logs.jobIds = [JOB];
    openOnGithub = vi.fn(async () => {});
    root = document.createElement("main");
    document.body.replaceChildren(root);
    const api = { ...history.api, ...logs.api, openOnGithub };
    page = new JobHistoryPage(root, api, () => {});
    await page.listen();
    history.history.jobs = [
        pastJob(JOB, { state: { name: "running" }, endedAt: null }),
        pastJob(7),
    ];
    history.history.githubRuns = [githubRun(3)];
    page.setShown(true);
    await vi.advanceTimersByTimeAsync(0);
});

afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
});

/** The test's DOM has no layout: every line gets the same height. */
function giveLogsAHeight() {
    vi.spyOn(HTMLElement.prototype, "scrollHeight", "get").mockImplementation(function (
        this: HTMLElement,
    ) {
        return this.hidden ? 0 : this.querySelectorAll(".log-line").length * LINE_HEIGHT;
    });
    vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockReturnValue(BOX_HEIGHT);
}

const text = (node: Element | null | undefined) => node?.textContent?.replace(/\s+/g, " ").trim();
const isVisible = (node: Element) => node.closest("[hidden]") === null;
const button = (name: string) =>
    [...root.querySelectorAll("button")].find(
        (b) => (b.getAttribute("aria-label") ?? text(b)) === name && isVisible(b),
    );
const box = () => root.querySelector<HTMLElement>(".log") as HTMLElement;
const lines = () => [...box().querySelectorAll(".log-line")].map((line) => line.textContent);
const steps = () => [...root.querySelectorAll(".job-log-steps button")].map(text);
const chosen = () => text(root.querySelector('[aria-current="true"]'));
const poll = () => vi.advanceTimersByTimeAsync(1000);
const numbers = (from: number, to: number) =>
    Array.from({ length: to - from }, (_, index) => `line ${from + index}`);

async function openLog() {
    button("Log of test")?.click();
    await vi.advanceTimersByTimeAsync(0);
}

async function click(name: string) {
    const found = button(name);
    if (!found) throw new Error(`no button ${name}`);
    found.click();
    await vi.advanceTimersByTimeAsync(0);
}

async function chooseStep(index: number) {
    root.querySelectorAll<HTMLElement>(".job-log-steps button")[index]?.click();
    await vi.advanceTimersByTimeAsync(0);
}

function scrollTo(top: number) {
    box().scrollTop = top;
    box().dispatchEvent(new Event("scroll"));
}

const isAtEnd = () => box().scrollTop >= box().scrollHeight - BOX_HEIGHT;

describe("the way to a log", () => {
    it("is only there for jobs that have one", async () => {
        const offers = [...root.querySelectorAll("tbody button")].filter(
            (b) => text(b) === "Log" && isVisible(b),
        );

        expect(offers).toHaveLength(1);
    });

    it("leads back to the list, to the same job", async () => {
        logs.start("Build");
        await openLog();
        expect(document.activeElement).toBe(root.querySelector(".job-log h1"));
        expect(button("Log of test")).toBeUndefined();

        await click("All runs");

        expect(document.activeElement).toBe(button("Log of test"));
        logs.api.jobLog.mockClear();
        await poll();
        expect(logs.api.jobLog).not.toHaveBeenCalled();
    });

    it.each([
        ["another job", 7],
        ["the same job", JOB],
    ])("closes the log when a notification of %s was clicked", async (_which, clicked) => {
        logs.start("Build");
        await openLog();

        page.reveal(clicked);
        page.setShown(true);
        await vi.advanceTimersByTimeAsync(0);

        const row = root.querySelector<HTMLElement>(`[data-entry="job-${clicked}"]`) as HTMLElement;
        expect(isVisible(row)).toBe(true);
        expect(document.activeElement).toBe(row);
        expect(isVisible(box())).toBe(false);
        logs.api.jobLog.mockClear();
        await poll();
        expect(logs.api.jobLog).not.toHaveBeenCalled();
    });

    it("closes the log for a clicked notification also while another page is open", async () => {
        logs.start("Build");
        await openLog();
        page.setShown(false);

        page.reveal(7);
        page.setShown(true);
        await vi.advanceTimersByTimeAsync(0);

        const row = root.querySelector<HTMLElement>('[data-entry="job-7"]') as HTMLElement;
        expect(isVisible(row)).toBe(true);
        expect(document.activeElement).toBe(row);
    });

    it("asks for nothing while another page is open", async () => {
        logs.start("Build");
        await openLog();
        page.setShown(false);
        logs.api.jobLog.mockClear();

        await poll();
        expect(logs.api.jobLog).not.toHaveBeenCalled();

        page.setShown(true);
        await poll();
        expect(logs.api.jobLog).toHaveBeenCalled();
    });

    it("always has the one on GitHub next to it", async () => {
        await openLog();

        await click("Open on GitHub");

        expect(openOnGithub).toHaveBeenCalledWith("octo/one", {
            name: "job",
            runId: 1,
            jobId: JOB,
        });
    });

    it("says so when the log can't be read", async () => {
        logs.state = "unavailable";
        await openLog();

        expect(text(root.querySelector(".job-log"))).toContain("Backyard can't read the log");
        expect(isVisible(box())).toBe(false);
    });

    it("works without the logs", async () => {
        logs.api.jobLogs.mockRejectedValue("no such command");
        history.report([pastJob(1)]);
        await vi.advanceTimersByTimeAsync(0);

        expect(root.querySelectorAll("tbody tr")).toHaveLength(2);
    });
});

describe("the steps", () => {
    it("can't turn the text around them with their names", async () => {
        logs.start("Build \u202etset").state = "failed";
        await openLog();

        expect(steps()).toEqual([expect.stringMatching(/^Build tset Failed/)]);
        expect(text(root.querySelector('.job-log-pane [role="status"]'))).toBe(
            "Build tset · Failed",
        );
    });

    it("have their states and times", async () => {
        Object.assign(logs.start("Build"), { state: "failed", endedAt: Date.now() + 65_000 });
        Object.assign(logs.start("Skip"), { state: "skipped", endedAt: Date.now() });
        logs.start(null);
        logs.steps.push({ ...logs.start("Later"), state: "pending", startedAt: null });
        logs.steps.splice(3, 1);
        logs.current = 2;
        await openLog();
        await vi.advanceTimersByTimeAsync(3000);

        expect(steps()).toEqual([
            "Build Failed 1 min 5 s",
            "Skip Skipped –",
            "Step without a name Running 3 s",
            "Later Waiting –",
        ]);
    });

    it("keep the focus while the log goes on", async () => {
        logs.start("Build", ["one"]);
        await openLog();
        root.querySelector<HTMLElement>(".job-log-steps button")?.focus();
        const focused = document.activeElement;

        logs.start("Test");
        await poll();

        expect(document.activeElement).toBe(focused);
        expect(focused?.isConnected).toBe(true);
    });
});

describe("the lines", () => {
    it("are text, whatever a program prints", async () => {
        logs.start("Build", [
            "<img src=x onerror=alert(1)>",
            "\u001b[31mred\u001b[0m",
            "##[error]no",
        ]);
        await openLog();

        expect(lines()).toEqual(["<img src=x onerror=alert(1)>", "red", "Error: no"]);
        expect(box().querySelector("img")).toBeNull();
        expect(box().querySelector(".color-1")?.textContent).toBe("red");
        expect(box().querySelector<HTMLElement>('[data-kind="error"]')?.dataset.line).toBe("3");
    });

    it("arrive while the job runs, and only once", async () => {
        const step = logs.start("Build", ["one"]);
        await openLog();

        step.newest = ["two", "three"];
        await poll();
        expect(lines()).toEqual(["one", "two", "three"]);

        step.lines.push("two");
        step.newest = ["three", "four"];
        await poll();
        expect(lines()).toEqual(["one", "two", "three", "four"]);
        expect(logs.api.jobLog).toHaveBeenLastCalledWith(JOB, { step: 0, from: 1 });
    });

    it("are not mixed up by an answer that comes late", async () => {
        logs.start("Build", ["of build"]);
        const test = logs.start("Test", ["of test"]);
        await openLog();
        test.lines.push("late");
        let arrive = () => {};
        const slow = new Promise<void>((resolve) => {
            arrive = resolve;
        });
        const answer = logs.api.jobLog.getMockImplementation() as typeof logs.api.jobLog;
        logs.api.jobLog.mockImplementationOnce(async (...args) => {
            const log = await answer(...args);
            await slow;
            return log;
        });
        await poll();

        await chooseStep(0);
        arrive();
        await vi.advanceTimersByTimeAsync(0);

        expect(lines()).toEqual(["of build"]);
    });

    it("of another job don't come in late", async () => {
        history.history.jobs = [pastJob(JOB), pastJob(7)];
        logs.jobIds = [JOB, 7];
        history.report(history.history.jobs);
        await vi.advanceTimersByTimeAsync(0);
        const offers = [...root.querySelectorAll<HTMLElement>("tbody button")].filter(
            (b) => text(b) === "Log" && isVisible(b),
        );
        logs.start("Of the first", ["first"]);
        let arrive = () => {};
        const slow = new Promise<void>((resolve) => {
            arrive = resolve;
        });
        const answer = logs.api.jobLog.getMockImplementation() as typeof logs.api.jobLog;
        logs.api.jobLog.mockImplementationOnce(async (...args) => {
            const log = await answer(...args);
            await slow;
            return log;
        });
        offers[0]?.click();
        await click("All runs");
        offers[1]?.click();
        logs.steps = [];
        logs.start("Of the second", ["second"]);

        arrive();
        await vi.advanceTimersByTimeAsync(0);
        expect(lines()).not.toContain("first");
        await poll();
        expect(lines()).toEqual(["second"]);
    });

    it("of a step without any say why", async () => {
        logs.start("Build");
        await openLog();

        expect(text(box())).toBe("This step hasn't printed anything yet.");
        logs.steps[0]?.lines.push("one");
        await poll();
        expect(text(box())).toBe("one");
    });
});

describe("an error that comes late", () => {
    const FAILURE = "The saved log of this job can't be read.";
    let failLate: () => void;
    let late: Promise<never>;

    beforeEach(async () => {
        late = new Promise<never>((_, reject) => {
            failLate = () => reject(FAILURE);
        });
        logs.jobIds = [JOB, 7];
        logs.state = "ended";
        history.history.jobs = [pastJob(JOB), pastJob(7)];
        history.report(history.history.jobs);
        await vi.advanceTimersByTimeAsync(0);
        logs.start("Long", numbers(0, 9000));
        logs.start("Short", ["short"]);
        logs.current = 0;
        await openLogAt(0);
    });

    const openLogAt = async (row: number) => {
        const offers = [...root.querySelectorAll<HTMLElement>("tbody button")].filter(
            (b) => text(b) === "Log" && isVisible(b),
        );
        offers[row]?.click();
        await vi.advanceTimersByTimeAsync(0);
    };
    const search = async (wanted: string) => {
        const field = root.querySelector<HTMLInputElement>('input[type="search"]')!;
        field.value = wanted;
        field.dispatchEvent(new Event("input"));
        await vi.advanceTimersByTimeAsync(1000);
    };
    const shownError = () =>
        [...root.querySelectorAll('.job-log [role="alert"]')].filter(isVisible).map(text);

    const requests: [string, () => Promise<void>][] = [
        [
            "earlier lines",
            async () => {
                logs.api.earlierLogLines.mockImplementationOnce(() => late);
                await click("Show earlier lines");
            },
        ],
        [
            "later lines",
            async () => {
                await search("line 4321");
                logs.api.logLinesFrom.mockImplementationOnce(() => late);
                await click("Show later lines");
            },
        ],
        [
            "the first error",
            async () => {
                logs.api.firstLogError.mockImplementationOnce(() => late);
                await click("First error");
            },
        ],
        [
            "the lines around a hit",
            async () => {
                logs.api.logLinesFrom.mockImplementationOnce(() => late);
                await search("line 4321");
            },
        ],
    ];

    it.each(requests)("about %s is shown while the log is open", async (_, ask) => {
        await ask();

        failLate();
        await vi.advanceTimersByTimeAsync(0);

        expect(shownError()).toEqual([FAILURE]);
    });

    it.each(requests)("about %s isn't shown with the log of another job", async (_, ask) => {
        await ask();
        await click("All runs");
        logs.steps = [];
        logs.start("Of the second", ["second"]);
        await openLogAt(1);
        expect(lines()).toEqual(["second"]);

        failLate();
        await vi.advanceTimersByTimeAsync(0);

        expect(shownError()).toEqual([]);
    });

    it("about earlier or later lines isn't shown with another step", async () => {
        await search("line 4321");
        logs.api.earlierLogLines.mockImplementationOnce(() => late);
        logs.api.logLinesFrom.mockImplementationOnce(() => late);
        await click("Show earlier lines");
        await click("Show later lines");
        await chooseStep(1);
        expect(lines()).toEqual(["short"]);

        failLate();
        await vi.advanceTimersByTimeAsync(0);

        expect(shownError()).toEqual([]);
    });
});

describe("following", () => {
    it("stays at the newest line and goes on with the next step", async () => {
        const build = logs.start("Build", numbers(0, 50));
        await openLog();
        expect(isAtEnd()).toBe(true);
        expect(button("Follow the log")).toBeUndefined();

        build.state = "succeeded";
        logs.start("Test", ["testing"]);
        await poll();

        expect(chosen()).toMatch(/^Test/);
        expect(lines()).toEqual(["testing"]);
        expect(text(root.querySelector('.job-log-pane [role="status"]'))).toBe("Test · Running");
    });

    it("stops when the user scrolls up, and says what is new", async () => {
        const step = logs.start("Build", numbers(0, 50));
        await openLog();

        scrollTo(100);
        step.lines.push(...numbers(50, 53));
        await poll();
        logs.start("Test");
        await poll();

        expect(box().scrollTop).toBe(100);
        expect(chosen()).toMatch(/^Build/);
        expect(text(root.querySelector(".job-log-bar"))).toContain("3 new lines");

        await click("Follow the log");

        expect(chosen()).toMatch(/^Test/);
        expect(document.activeElement).toBe(box());
        expect(button("Follow the log")).toBeUndefined();
    });

    it("stops even if new lines come before the browser tells of the scrolling", async () => {
        const step = logs.start("Build", numbers(0, 50));
        await openLog();

        box().scrollTop = 100;
        step.lines.push("next");
        await poll();

        expect(box().scrollTop).toBe(100);
        expect(button("Follow the log")).toBeDefined();
    });

    it("goes on when the user scrolls back down", async () => {
        const step = logs.start("Build", numbers(0, 50));
        await openLog();
        scrollTo(100);

        scrollTo(50 * LINE_HEIGHT - BOX_HEIGHT);
        step.lines.push("next");
        await poll();

        expect(isAtEnd()).toBe(true);
    });

    it("leaves a step alone that the user has chosen", async () => {
        logs.start("Build", ["built"]).state = "succeeded";
        logs.start("Test", ["testing"]);
        await openLog();

        await chooseStep(0);
        await poll();
        expect(lines()).toEqual(["built"]);

        await click("Follow the log");
        expect(lines()).toEqual(["testing"]);
    });

    it("keeps the focus in the log, also if the next step has printed nothing", async () => {
        logs.start("Build", ["built"]);
        await openLog();
        logs.start("Test");
        await poll();
        await chooseStep(0);
        await click("Follow the log");

        expect(document.activeElement).toBe(box());
        expect(isVisible(box())).toBe(true);
    });

    it("ends with the job, at the step that failed", async () => {
        logs.start("Build", ["broken"]).state = "failed";
        logs.start("Report", ["reported"]);
        await openLog();
        logs.state = "ended";
        logs.current = 0;
        await poll();

        expect(chosen()).toMatch(/^Build/);
        expect(lines()).toEqual(["broken"]);
        logs.api.jobLog.mockClear();
        await poll();
        expect(logs.api.jobLog).not.toHaveBeenCalled();

        await chooseStep(1);
        expect(lines()).toEqual(["reported"]);
    });
});

describe("a huge log", () => {
    it("starts with its last lines, and has the earlier ones on request", async () => {
        logs.start("Build", numbers(0, 5000));
        await openLog();
        expect([lines().length, lines()[0]]).toEqual([2000, "line 3000"]);

        await click("Show earlier lines");
        expect([lines().length, lines()[0]]).toEqual([4000, "line 1000"]);
        expect(box().scrollTop).toBe(4000 * LINE_HEIGHT);

        await click("Show earlier lines");
        expect(lines()).toEqual(numbers(0, 5000));
        expect(button("Show earlier lines")).toBeUndefined();
    });

    it("doesn't grow without end while it is followed", async () => {
        const step = logs.start("Build", []);
        await openLog();
        for (let begin = 0; begin < 14_000; begin += 1000) {
            step.lines.push(...numbers(begin, begin + 1000));
            await poll();
        }

        expect(lines().length).toBeLessThanOrEqual(10_000);
        expect(lines().at(-1)).toBe("line 13999");
        expect(button("Show earlier lines")).toBeDefined();
    });

    it("goes on with the newest lines when too many came at once", async () => {
        const step = logs.start("Build", numbers(0, 10));
        await openLog();

        step.lines.push(...numbers(10, 6000));
        await poll();

        expect(lines()).toEqual(numbers(4000, 6000));
    });

    it("doesn't take away what the user reads", async () => {
        const step = logs.start("Build", numbers(0, 100));
        await openLog();
        scrollTo(100);

        step.lines.push(...numbers(100, 6000));
        await poll();
        expect(lines()).toEqual(numbers(0, 100));
        expect(text(root.querySelector(".job-log-bar"))).toContain("5900 new lines");

        await click("Follow the log");
        expect(lines()).toEqual(numbers(4000, 6000));
    });
});
