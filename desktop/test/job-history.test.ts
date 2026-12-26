// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { GithubRun, HistoryJob, JobState } from "../src/api";
import { JobHistoryPage } from "../src/features/runs/job-history";
import { FakeJobHistory, githubRun, MINUTE, pastJob } from "./support/job-history";
import { FakeJobLogs } from "./support/job-log";

const NOW = new Date("2026-12-24T12:00:00");

let history: FakeJobHistory;
let openOnGithub: ReturnType<typeof vi.fn<(...args: unknown[]) => Promise<void>>>;
let showWorkflows: ReturnType<typeof vi.fn<() => void>>;
let root: HTMLElement;

beforeEach(() => {
    vi.useFakeTimers({ now: NOW });
    history = new FakeJobHistory();
    openOnGithub = vi.fn(async () => {});
    showWorkflows = vi.fn();
    root = document.createElement("main");
    document.body.replaceChildren(root);
});

afterEach(() => {
    vi.useRealTimers();
});

const settle = () => vi.advanceTimersByTimeAsync(0);

/** Opens the page with these jobs, newest first. */
async function open(...jobs: HistoryJob[]): Promise<JobHistoryPage> {
    history.history.jobs = jobs;
    const page = new JobHistoryPage(
        root,
        { ...history.api, ...new FakeJobLogs().api, openOnGithub },
        showWorkflows,
    );
    await page.listen();
    page.setShown(true);
    await settle();
    return page;
}

const text = (node: Element | null | undefined) => node?.textContent?.replace(/\s+/g, " ").trim();
const rows = () => [...root.querySelectorAll<HTMLElement>("tbody tr")];
const cell = (row: number, column: string) =>
    text(rows()[row]?.querySelector(`[data-cell="${column}"]`));
const button = (name: string) =>
    [...root.querySelectorAll("button")].find(
        (b) => (b.getAttribute("aria-label") ?? text(b)) === name,
    );
const count = () => text(root.querySelector('[role="status"]'));

function choose(label: string, value: string) {
    const select = [...root.querySelectorAll("label")].find((l) => text(l)?.startsWith(label))
        ?.control as HTMLSelectElement;
    select.value = value;
    select.dispatchEvent(new Event("change"));
}

const inState = (state: JobState, change: Partial<HistoryJob> = {}) =>
    pastJob(1, { state, ...change });
const finished = (conclusion: string | null, change: Partial<HistoryJob> = {}) =>
    inState({ name: "finished", conclusion }, change);

describe("the list of jobs", () => {
    it("shows what a job was about, how it ended, and how long it took", async () => {
        await open(
            pastJob(2, { arrivedAt: NOW.getTime() - 90 * MINUTE, startedAt: null, runAttempt: 2 }),
            pastJob(1),
        );

        expect(rows()).toHaveLength(2);
        expect(cell(0, "job")).toBe("test octo/one · CI · attempt 2");
        expect(cell(0, "started")).toBe("10:30");
        expect(cell(1, "job")).toBe("test octo/one · CI");
        expect(cell(1, "branch")).toBe("main 0123456");
        expect(cell(1, "result")).toBe("Passed");
        expect(cell(1, "started")).toBe("23 Dec, 10:00");
        expect(cell(1, "time")).toBe("2 min 5 s");
    });

    it("opens the job on GitHub", async () => {
        await open(pastJob(9001));

        button("Open test on GitHub")?.click();

        expect(openOnGithub).toHaveBeenCalledWith("octo/one", {
            name: "job",
            runId: 1,
            jobId: 9001,
        });
    });

    it.each([
        ["success", "Passed"],
        ["failure", "Failed"],
        ["timed_out", "Timed out"],
        ["cancelled", "Cancelled"],
        ["action_required", "Action required"],
    ])("calls the conclusion %s %s", async (conclusion, label) => {
        await open(finished(conclusion));

        expect(cell(0, "result")).toBe(label);
    });

    it("doesn't claim a result that nobody has said", async () => {
        const older = { name: null, workflow: null, branch: null, commit: null, runAttempt: null };
        await open(finished(null, older));

        expect(cell(0, "result")).toMatch(/^Unknown .*Open the job on GitHub/);
        expect(cell(0, "job")).toBe("Job 1 octo/one");
        expect(cell(0, "branch")).toBe("–");
    });

    it("waits a moment for the result of a job that just ended", async () => {
        await open(finished(null, { endedAt: NOW.getTime() - 1_000 }));
        expect(cell(0, "result")).toBe("Waiting for result");

        await vi.advanceTimersByTimeAsync(MINUTE);

        expect(cell(0, "result")).toMatch(/^Unknown/);
    });

    it("stops waiting for a result although the machine slept meanwhile", async () => {
        await open(finished(null, { endedAt: NOW.getTime() - 1_000 }));

        vi.setSystemTime(NOW.getTime() + 60 * MINUTE);
        await vi.advanceTimersByTimeAsync(1_000);

        expect(cell(0, "result")).toMatch(/^Unknown/);
    });

    it("names the day of a job once it is no longer today", async () => {
        await open(pastJob(1, { startedAt: NOW.getTime() }));
        expect(cell(0, "started")).toBe("12:00");

        vi.setSystemTime(NOW.getTime() + 24 * 60 * MINUTE);
        await vi.advanceTimersByTimeAsync(1_000);

        expect(cell(0, "started")).toBe("24 Dec, 12:00");
    });

    it("says why a job didn't start here", async () => {
        await open(inState({ name: "notStarted", detail: "could not pull node:22" }));

        expect(cell(0, "result")).toBe(
            "Didn't start The run went to GitHub instead. Reason: could not pull node:22",
        );
    });

    it("says that a job was cancelled before it started, as when its image took too long", async () => {
        await open(finished("cancelled", { startedAt: null }));

        expect(cell(0, "result")).toBe("Cancelled It was cancelled before it started here.");
    });

    it("says that Backyard was closed before a job ended", async () => {
        await open(finished("cancelled", { interrupted: true }));

        expect(cell(0, "result")).toBe("Cancelled Backyard was closed before this job ended.");
    });

    it("counts the time of a running job", async () => {
        const running = inState(
            { name: "running" },
            { startedAt: NOW.getTime() - 50_000, endedAt: null },
        );
        await open(running);
        expect(cell(0, "time")).toBe("50 s");

        await vi.advanceTimersByTimeAsync(15_000);

        expect(cell(0, "time")).toBe("1 min 5 s");
    });

    it("follows new jobs and results without taking the focus away", async () => {
        const running = inState({ name: "running" }, { endedAt: null });
        await open(running);
        const link = button("Open test on GitHub");
        link?.focus();

        history.report([pastJob(2, { name: "build" }), finished("failure")]);
        await settle();

        expect([cell(0, "job"), cell(1, "result")]).toEqual(["build octo/one · CI", "Failed"]);
        expect(document.activeElement).toBe(link);
    });

    it("shows names as text", async () => {
        await open(pastJob(1, { name: "<img src=x>" }));

        expect(root.querySelector("img")).toBeNull();
    });
});

describe("runs that went to GitHub", () => {
    const openRuns = (runs: GithubRun[], ...jobs: HistoryJob[]) => {
        history.history.githubRuns = runs;
        return open(...jobs);
    };
    const advice = (row: number) => text(rows()[row]?.querySelector("details p"));

    it("say why, and what helps", async () => {
        await openRuns([githubRun(7)]);

        expect(cell(0, "job")).toBe("ci.yml octo/one");
        expect(cell(0, "result")).toMatch(/^Went to GitHub This machine was offline\./);
        expect(cell(0, "started")).toBe("23 Dec, 22:41");
        expect(cell(0, "time")).toBe("–");
        expect(advice(0)).toMatch(/Re-run all jobs/);
    });

    it("have only their number if someone else started them", async () => {
        await openRuns([
            githubRun(7, { reason: "actor_not_owner", workflowFile: null, runAttempt: 2 }),
        ]);

        expect(cell(0, "job")).toBe("Run 7 octo/one · attempt 2");
        expect(cell(0, "result")).toMatch(/Someone else started it/);
    });

    it("open on GitHub", async () => {
        await openRuns([githubRun(7)]);

        button("Open ci.yml on GitHub")?.click();

        expect(openOnGithub).toHaveBeenCalledWith("octo/one", { name: "run", runId: 7 });
    });

    it("stand among the jobs by their time", async () => {
        const at = (hour: number) => ({ arrivedAt: Date.parse(`2026-12-23T${hour}:00:00`) });

        await openRuns([githubRun(7)], pastJob(2, at(23)), pastJob(1, at(10)));

        expect(rows().map((row) => row.dataset.entry)).toEqual(["job-2", "run-7-1", "job-1"]);
    });

    it("keep an opened advice open when the list changes", async () => {
        await openRuns([githubRun(7)]);
        const details = root.querySelector("details");
        if (details) details.open = true;

        history.report([pastJob(1)]);
        await settle();

        expect(rows()).toHaveLength(2);
        expect(root.querySelector("tbody details[open]")).toBe(details);
    });

    it("can be picked out, together with the jobs that were moved there", async () => {
        await openRuns(
            [githubRun(7)],
            pastJob(3, { state: { name: "notStarted", detail: "no image" } }),
            pastJob(2, {
                state: { name: "finished", conclusion: "cancelled" },
                movedBecause: "device_lost",
            }),
            pastJob(1),
        );

        choose("Result", "github");

        expect(rows().map((row) => row.dataset.entry)).toEqual(["run-7-1", "job-3", "job-2"]);
    });
});

describe("a job whose run was moved to GitHub", () => {
    const moved = { movedBecause: "device_lost" };

    it.each([["cancelled"], [null]])("isn't just called %s", async (conclusion) => {
        await open(finished(conclusion, moved));

        expect(cell(0, "result")).toMatch(/^Moved to GitHub This machine lost its connection/);
    });

    it("keeps the result it had reached before", async () => {
        await open(finished("success", moved));

        expect(cell(0, "result")).toMatch(/^Passed This machine lost its connection/);
    });

    it("also says that Backyard was closed", async () => {
        await open(finished("cancelled", { ...moved, interrupted: true }));

        expect(cell(0, "result")).toMatch(
            /Backyard was closed before this job ended\. This machine/,
        );
    });
});

describe("workflows that can't ask Backyard", () => {
    const notice = () => root.querySelector<HTMLElement>("[data-cannot-ask]");

    it("are named without claiming that one of them ran", async () => {
        const page = await open();
        expect(notice()?.hidden).toBe(true);

        page.showCannotAsk([{ repository: "octo/one", file: "deploy.yml", job: "pick" }]);

        expect(notice()?.hidden).toBe(false);
        expect(text(notice())).toMatch(/can't show up here/);
        // A branch may have a version that can ask.
        expect(text(notice())).toMatch(/^On the default branch/);
        // A second "permissions:" in one job would break the file.
        expect(text(notice())).toMatch(/already has "permissions:", add only the second line/);
        expect(text(notice()?.querySelector("li"))).toBe('deploy.yml in octo/one, job "pick"');
        expect(text(notice()?.querySelector("pre"))).toBe("permissions: id-token: write");
        button("Show the workflows")?.click();
        expect(showWorkflows).toHaveBeenCalled();
    });

    it("are gone once a check finds them fixed", async () => {
        const page = await open();
        page.showCannotAsk([{ repository: "octo/one", file: "deploy.yml", job: "pick" }]);

        page.showCannotAsk([]);

        expect(notice()?.hidden).toBe(true);
    });
});

describe("filters", () => {
    const jobs = [
        pastJob(5, { repository: "octo/two" }),
        pastJob(4, { state: { name: "finished", conclusion: "failure" } }),
        pastJob(3, { state: { name: "running" }, endedAt: null }),
        pastJob(2, { state: { name: "finished", conclusion: "skipped" } }),
        pastJob(1),
    ];
    const shown = () => rows().map((row) => row.dataset.entry);

    it("filters by repository and by result", async () => {
        await open(...jobs);
        expect(count()).toBe("5 entries");

        choose("Repository", "octo/one");
        expect(shown()).toEqual(["job-4", "job-3", "job-2", "job-1"]);
        choose("Result", "failed");
        expect(shown()).toEqual(["job-4"]);
        expect(count()).toBe("1 of 5 entries");
        choose("Result", "running");
        expect(shown()).toEqual(["job-3"]);
        choose("Result", "other");
        expect(shown()).toEqual(["job-2"]);
    });

    it("offers a way back when nothing matches", async () => {
        await open(...jobs);
        choose("Result", "cancelled");
        expect(rows()).toHaveLength(0);

        button("Show all")?.click();

        expect(rows()).toHaveLength(5);
    });

    it("keeps the choice while jobs come and go", async () => {
        await open(...jobs);
        choose("Repository", "octo/two");

        history.report([pastJob(1)]);
        await settle();
        expect(rows()).toHaveLength(0);

        history.report([pastJob(6, { repository: "octo/two" }), pastJob(1)]);
        await settle();
        expect(shown()).toEqual(["job-6"]);
    });
});

describe("a job that was opened from its notification", () => {
    const jobs = [pastJob(3), pastJob(2, { repository: "octo/two" }), pastJob(1)];
    const focused = () => (document.activeElement as HTMLElement).dataset.entry;

    it("has the focus, although the filters had left it out", async () => {
        const page = await open(...jobs);
        choose("Repository", "octo/two");

        page.reveal(1);
        page.setShown(true);
        await settle();

        expect(rows()).toHaveLength(3);
        expect(focused()).toBe("job-1");
    });

    it("is found among the runs that went to GitHub", async () => {
        // The run has the number of the job.
        history.history.githubRuns = [githubRun(1)];
        const page = await open(...jobs);
        choose("Result", "github");
        expect(rows()).toHaveLength(1);

        page.reveal(1);
        page.setShown(true);
        await settle();

        expect(rows()).toHaveLength(4);
        expect(focused()).toBe("job-1");
    });

    it("stands out until the page is left", async () => {
        const marked = () =>
            [...root.querySelectorAll<HTMLElement>('[aria-current="true"]')].map(
                (row) => row.dataset.entry,
            );
        const page = await open(...jobs);
        page.reveal(1);
        page.setShown(true);
        await settle();
        expect(marked()).toEqual(["job-1"]);

        page.reveal(2);
        page.setShown(true);
        await settle();
        expect(marked()).toEqual(["job-2"]);

        page.setShown(false);
        expect(marked()).toEqual([]);
    });

    it("doesn't take the focus again when jobs change", async () => {
        const page = await open(...jobs);
        page.reveal(1);
        page.setShown(true);
        await settle();
        button("Open test on GitHub")?.focus();

        history.report([pastJob(4), ...jobs]);
        await settle();

        expect(document.activeElement?.textContent).toBe("Open");
    });

    it("no longer takes the focus once the user has left the page without seeing it", async () => {
        const page = await open(...jobs);
        history.api.jobHistory.mockRejectedValueOnce("the shell is busy");
        page.reveal(1);
        page.setShown(true);
        await settle();
        page.setShown(false);

        page.setShown(true);
        await settle();

        expect(focused()).toBeUndefined();
    });

    it("may have left the list", async () => {
        const page = await open(...jobs);

        page.reveal(99);
        page.setShown(true);
        await settle();

        expect(rows()).toHaveLength(3);
    });
});

describe("the page", () => {
    it("says what will be there while there are no jobs", async () => {
        await open();

        expect(text(root)).toMatch(/Nothing yet/);
        expect(text(root)).toMatch(/90 days/);
        expect(root.querySelector("table")?.closest("[hidden]")).not.toBeNull();
    });

    it("says that an earlier list couldn't be read", async () => {
        history.history.wasUnreadable = true;
        await open(pastJob(1));

        expect(text(root)).toMatch(
            /earlier list couldn't be read.*saved logs of its jobs were deleted.*jobs\.unreadable\.json/,
        );
    });

    it("only asks for the jobs while it is open", async () => {
        const page = await open(pastJob(1));
        page.setShown(false);

        history.report([pastJob(2), pastJob(1)]);
        await settle();
        expect(history.api.jobHistory).toHaveBeenCalledTimes(1);

        page.setShown(true);
        await settle();
        expect(rows()).toHaveLength(2);
    });

    it("shows why the jobs can't be loaded", async () => {
        history.api.jobHistory.mockRejectedValueOnce("no such command");
        await open();

        expect(text(root.querySelector('[role="alert"]'))).toMatch(/no such command/);
    });
});
