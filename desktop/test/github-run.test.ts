// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { GithubJobs, GithubRun, HistoryJob } from "../src/api";
import { JobHistoryPage } from "../src/features/runs/job-history";
import { FakeJobHistory, githubRun, pastJob } from "./support/job-history";
import { FakeJobLogs, githubJob } from "./support/job-log";
import { isVisible, settle, textOf } from "./support/open-log";

const NOW = new Date("2026-12-24T12:00:00");

let history: FakeJobHistory;
let logs: FakeJobLogs;
let openOnGithub: ReturnType<typeof vi.fn<(...args: unknown[]) => Promise<void>>>;
let root: HTMLElement;
let page: JobHistoryPage;

beforeEach(() => {
    vi.useFakeTimers({ now: NOW });
    history = new FakeJobHistory();
    logs = new FakeJobLogs();
    logs.state = "ended";
    openOnGithub = vi.fn(async () => {});
    root = document.createElement("main");
    document.body.replaceChildren(root);
});

afterEach(() => {
    vi.useRealTimers();
});

const button = (name: string) =>
    [...root.querySelectorAll("button")].find(
        (b) => (b.getAttribute("aria-label") ?? textOf(b)) === name && isVisible(b),
    );

async function click(name: string): Promise<void> {
    const found = button(name);
    if (!found) throw new Error(`no button ${name}`);
    found.click();
    await settle();
}

const jobs = () => [...root.querySelectorAll(".github-jobs li")].filter(isVisible).map(textOf);
const shown = () =>
    [...root.querySelectorAll("h1, h2, p, pre, .log-line")].filter(isVisible).map(textOf);
const title = () => textOf([...root.querySelectorAll("h1")].find(isVisible));
const alerts = () => [...root.querySelectorAll('[role="alert"]')].filter(isVisible).map(textOf);

async function openPage(githubRuns: GithubRun[], ...past: HistoryJob[]): Promise<void> {
    Object.assign(history.history, { githubRuns, jobs: past });
    const api = { ...history.api, ...logs.api, openOnGithub };
    page = new JobHistoryPage(root, api, () => {});
    await page.listen();
    page.setShown(true);
    await settle();
}

/** Opens a run that has these jobs on GitHub. */
async function openRun(found: GithubJobs["jobs"], total = found.length): Promise<void> {
    logs.onGithub = { jobs: found, total };
    await openPage([githubRun(3)]);
    await click("Logs of ci.yml on GitHub");
}

/** A question that isn't answered until the test does. */
function pending<T>() {
    let answer: (value: T) => void = () => {};
    let refuse: (reason: string) => void = () => {};
    const promise = new Promise<T>((resolve, reject) => {
        answer = resolve;
        refuse = reject;
    });
    return { promise, answer, refuse };
}

describe("the jobs of a run on GitHub", () => {
    it("lists them with their result", async () => {
        await openRun([
            githubJob(1),
            githubJob(2, { conclusion: "success", name: null }),
            githubJob(3, { conclusion: "skipped" }),
            githubJob(4, { conclusion: null, status: "in_progress", completedAt: null }),
            githubJob(5, { conclusion: null, status: "queued", completedAt: null }),
        ]);

        expect(title()).toBe("ci.yml");
        expect(logs.api.githubRunJobs).toHaveBeenCalledWith({
            repository: "octo/one",
            runId: 3,
            attempt: 1,
        });
        expect(jobs()).toEqual([
            "job 1Failed1 min 5 sLogOpen",
            "Job 2Passed1 min 5 sLogOpen",
            "job 3Skipped–Open",
            "job 4Running–Open",
            "job 5Waiting–Open",
        ]);
        expect(shown()).toContain("The log of a job can be opened once the job is over.");
    });

    it("are those of the attempt that the server started on GitHub", async () => {
        const moved = { movedBecause: "device_lost", runAttempt: 1 };
        await openPage([], pastJob(1, moved), pastJob(2, { name: "stayed" }));
        expect(button("Logs of stayed on GitHub")).toBeUndefined();

        await click("Logs of test on GitHub");

        expect(title()).toBe("CI");
        const run = { repository: "octo/one", runId: 1, attempt: 2 };
        expect(logs.api.githubRunJobs).toHaveBeenCalledWith(run);
    });

    it("are those of the latest attempt if nobody knows which one it was", async () => {
        await openPage([], pastJob(1, { movedBecause: "device_lost", runAttempt: null }));

        await click("Logs of test on GitHub");

        const run = { repository: "octo/one", runId: 1, attempt: null };
        expect(logs.api.githubRunJobs).toHaveBeenCalledWith(run);
    });

    it("says how many are missing", async () => {
        await openRun([githubJob(1)], 600);

        expect(shown()).toContain("These are 1 of 600 jobs. The others are on GitHub.");
    });

    it("says why GitHub's answer didn't come, and can ask again", async () => {
        logs.api.githubRunJobs.mockRejectedValueOnce("the Backyard worker is too old for this");
        await openRun([githubJob(1)]);
        expect(alerts()).toEqual(["the Backyard worker is too old for this"]);

        await click("Refresh");

        expect(alerts()).toEqual([]);
        expect(jobs()).toHaveLength(1);
    });

    it("don't show up in another run that was opened meanwhile", async () => {
        const slow = pending<GithubJobs>();
        logs.api.githubRunJobs.mockReturnValueOnce(slow.promise);
        await openPage([githubRun(3), githubRun(4, { workflowFile: "other.yml" })]);
        await click("Logs of ci.yml on GitHub");
        await click("All runs");
        await click("Logs of other.yml on GitHub");

        slow.answer({ jobs: [githubJob(1)], total: 1 });
        await settle();

        expect(title()).toBe("other.yml");
        expect(jobs()).toEqual([]);
    });

    it("open on GitHub", async () => {
        await openRun([githubJob(1)]);

        await click("Open job 1 on GitHub");
        await click("Open on GitHub");

        const job = { name: "job", runId: 3, jobId: 1 };
        expect(openOnGithub).toHaveBeenCalledWith("octo/one", job);
        expect(openOnGithub).toHaveBeenCalledWith("octo/one", { name: "run", runId: 3 });
    });

    it("lead back to the list, with the focus where it was", async () => {
        await openRun([]);

        await click("All runs");

        expect(title()).toBe("Runs");
        expect(document.activeElement).toBe(button("Logs of ci.yml on GitHub"));
    });
});

describe("the log of a job on GitHub", () => {
    it("is downloaded and shown like any other", async () => {
        logs.start("Test", ["##[error]broken"]).state = "failed";
        logs.failure = { step: 0, text: "Job: job 1" };
        await openRun([githubJob(1)]);

        await click("Log of job 1");

        expect(logs.api.openGithubLog).toHaveBeenCalledWith("octo/one", 1);
        expect(title()).toBe("job 1");
        expect(shown()).toContain("Failed step: Test");
        expect(root.querySelectorAll(".log-line")).toHaveLength(1);
        const notes = shown().join(" ");
        expect(notes).toContain("downloaded this log from GitHub and doesn't save it");
        expect(notes).not.toContain("keeps logs only on this machine");
    });

    it("leads back to the jobs, with the focus where it was", async () => {
        await openRun([githubJob(1), githubJob(2)]);
        await click("Log of job 2");

        await click("All jobs of this run");

        expect(title()).toBe("ci.yml");
        expect(document.activeElement).toBe(button("Log of job 2"));
    });

    it("says that it is being downloaded, and why it didn't come", async () => {
        const slow = pending<undefined>();
        logs.api.openGithubLog.mockReturnValueOnce(slow.promise);
        await openRun([githubJob(1)]);
        await click("Log of job 1");
        expect(shown()).toContain("Downloading the log of job 1 from GitHub…");

        slow.refuse("GitHub has no log of this job.");
        await settle();

        expect(alerts()).toEqual(["GitHub has no log of this job."]);
        expect(shown()).not.toContain("Downloading the log of job 1 from GitHub…");
        expect(title()).toBe("ci.yml");
    });

    it("doesn't open any more after the user left", async () => {
        const slow = pending<undefined>();
        logs.api.openGithubLog.mockReturnValueOnce(slow.promise);
        await openRun([githubJob(1)]);
        await click("Log of job 1");
        await click("All runs");

        slow.answer(undefined);
        await settle();

        expect(title()).toBe("Runs");
        expect(logs.api.jobLog).not.toHaveBeenCalled();
    });

    it("gives way to a job whose notification was clicked", async () => {
        logs.onGithub = { jobs: [githubJob(1)], total: 1 };
        await openPage([githubRun(3)], pastJob(9));
        await click("Logs of ci.yml on GitHub");
        await click("Log of job 1");

        page.reveal(9);
        page.setShown(true);
        await settle();

        expect(title()).toBe("Runs");
        expect(textOf(document.activeElement)).toContain("test");
    });
});
