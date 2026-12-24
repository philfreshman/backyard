// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { HistoryJob, JobState } from "../src/api";
import { JobHistoryPage } from "../src/job-history";
import { FakeJobHistory, MINUTE, pastJob } from "./support/job-history";

const NOW = new Date("2026-12-24T12:00:00");

let history: FakeJobHistory;
let openOnGithub: ReturnType<typeof vi.fn<(...args: unknown[]) => Promise<void>>>;
let root: HTMLElement;

beforeEach(() => {
  vi.useFakeTimers({ now: NOW });
  history = new FakeJobHistory();
  openOnGithub = vi.fn(async () => {});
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
  const page = new JobHistoryPage(root, { ...history.api, openOnGithub });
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

    expect(openOnGithub).toHaveBeenCalledWith("octo/one", { name: "job", runId: 1, jobId: 9001 });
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

describe("filters", () => {
  const jobs = [
    pastJob(5, { repository: "octo/two" }),
    pastJob(4, { state: { name: "finished", conclusion: "failure" } }),
    pastJob(3, { state: { name: "running" }, endedAt: null }),
    pastJob(2, { state: { name: "finished", conclusion: "skipped" } }),
    pastJob(1),
  ];
  const shown = () => rows().map((row) => Number(row.dataset.job));

  it("filters by repository and by result", async () => {
    await open(...jobs);
    expect(count()).toBe("5 jobs");

    choose("Repository", "octo/one");
    expect(shown()).toEqual([4, 3, 2, 1]);
    choose("Result", "failed");
    expect(shown()).toEqual([4]);
    expect(count()).toBe("1 of 5 jobs");
    choose("Result", "running");
    expect(shown()).toEqual([3]);
    choose("Result", "other");
    expect(shown()).toEqual([2]);
  });

  it("offers a way back when nothing matches", async () => {
    await open(...jobs);
    choose("Result", "cancelled");
    expect(rows()).toHaveLength(0);

    button("Show all jobs")?.click();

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
    expect(shown()).toEqual([6]);
  });
});

describe("a job that was opened from its notification", () => {
  const jobs = [pastJob(3), pastJob(2, { repository: "octo/two" }), pastJob(1)];
  const focused = () => Number((document.activeElement as HTMLElement).dataset.job);

  it("has the focus, although the filters had left it out", async () => {
    const page = await open(...jobs);
    choose("Repository", "octo/two");

    page.reveal(1);
    page.setShown(true);
    await settle();

    expect(rows()).toHaveLength(3);
    expect(focused()).toBe(1);
  });

  it("stands out until the page is left", async () => {
    const marked = () =>
      [...root.querySelectorAll<HTMLElement>('[aria-current="true"]')].map((row) =>
        Number(row.dataset.job),
      );
    const page = await open(...jobs);
    page.reveal(1);
    page.setShown(true);
    await settle();
    expect(marked()).toEqual([1]);

    page.reveal(2);
    page.setShown(true);
    await settle();
    expect(marked()).toEqual([2]);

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

    expect(text(root)).toMatch(/No jobs yet/);
    expect(text(root)).toMatch(/90 days/);
    expect(root.querySelector("table")?.closest("[hidden]")).not.toBeNull();
  });

  it("says that an earlier list couldn't be read", async () => {
    history.history.wasUnreadable = true;
    await open(pastJob(1));

    expect(text(root)).toMatch(/earlier list couldn't be read.*jobs\.unreadable\.json/);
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
