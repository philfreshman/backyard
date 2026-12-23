// @vitest-environment happy-dom
import { describe, expect, it, vi } from "vitest";
import type { JobCheck, RepositoryCheck, WorkflowCheck, WorkflowProblem } from "../src/api";
import { WorkflowChecks } from "../src/workflows";
import { pullRequestApi } from "./support/pull-requests";

type Check = ConstructorParameters<typeof WorkflowChecks>[0]["checkWorkflows"];

const problem = (overrides: Partial<WorkflowProblem>): WorkflowProblem => ({
  code: "no_pick_job",
  job: null,
  line: null,
  detail: null,
  ...overrides,
});

const job = (id: string, overrides: Partial<JobCheck> = {}): JobCheck => ({
  id,
  placement: "stays_on_github",
  blockers: [],
  partialBlockers: [],
  ...overrides,
});

const oneFile = (check: Partial<WorkflowCheck>, name = "ci.yml"): RepositoryCheck => {
  const checked: WorkflowCheck = { state: "ready", problems: [], jobs: [], ...check };
  return { state: checked.state, workflows: [{ name, outcome: { checked }, setup: null }] };
};

/** The checks of an app that can check, but isn't asked for a proposal. */
const checksWith = (checkWorkflows: Check) => {
  const unexpected = async () => Promise.reject("not expected");
  return new WorkflowChecks({
    ...pullRequestApi(),
    openOnGithub: unexpected,
    checkWorkflows,
    proposeWorkflow: unexpected,
    editWorkflowOnGithub: unexpected,
  });
};

const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

/** The panel of one repository after its check came back with `result`. */
async function panelFor(result: RepositoryCheck): Promise<HTMLElement> {
  const panel = checksWith(async () => result).panel(5, "octo/one");
  await flush();
  return panel;
}

const text = (panel: HTMLElement, selector: string) =>
  panel.querySelector(selector)?.textContent?.trim();
const texts = (panel: HTMLElement, selector: string) =>
  [...panel.querySelectorAll(selector)].map((node) => node.textContent?.trim());
const againButton = (panel: HTMLElement) => panel.querySelector("button");

describe("workflow panel", () => {
  it.each([
    ["ready", "Ready"],
    ["needs_fix", "Needs a fix"],
    ["not_set_up", "Not set up"],
  ] as const)("shows the state %s", async (state, label) => {
    const panel = await panelFor(oneFile({ state }));

    expect(text(panel, "[data-check-state]")).toBe(label);
  });

  it("says so when a repository has no workflow", async () => {
    const panel = await panelFor({ state: "not_set_up", workflows: [] });

    expect(text(panel, "[data-check-state]")).toBe("Not set up");
    expect(text(panel, "[data-check-summary]")).toBe("This repository has no workflow yet.");
    expect(panel.querySelector("details")).toBeNull();
  });

  it("names the exact problem, the job and the line", async () => {
    const panel = await panelFor(
      oneFile({
        state: "needs_fix",
        problems: [
          problem({ code: "no_needs_pick", job: "test", line: 12 }),
          problem({ code: "fixed_runs_on", job: "lint", line: 20 }),
        ],
      }),
    );

    expect(text(panel, "[data-check-summary]")).toBe("2 problems in ci.yml.");
    const [first, second] = texts(panel, "[data-problem]");
    expect(first).toMatch(/^Line 12: .*"test".*needs/);
    expect(second).toMatch(/^Line 20: .*"lint".*runs-on/);
  });

  it("opens only the files that need a fix", async () => {
    const files = [
      ...oneFile({ state: "ready" }, "ready.yml").workflows,
      ...oneFile({ state: "needs_fix", problems: [problem({})] }, "broken.yml").workflows,
    ];
    const panel = await panelFor({ state: "needs_fix", workflows: files });

    const isOpen = [...panel.querySelectorAll("details")].map((details) => details.open);
    expect(isOpen).toEqual([false, true]);
  });

  it("says which jobs can't run here and why", async () => {
    const panel = await panelFor(
      oneFile({
        jobs: [
          job("pick", { placement: "pick" }),
          job("test", {
            placement: "follows_pick",
            partialBlockers: [{ code: "windows", detail: "windows-latest" }],
          }),
          job("integration", {
            placement: "cannot_run_here",
            blockers: [
              { code: "services", detail: null },
              { code: "docker", detail: "docker build" },
            ],
          }),
        ],
      }),
    );

    expect(text(panel, "[data-check-summary]")).toBe("1 job can run on this machine.");
    const [, test, integration] = texts(panel, "[data-job]");
    expect(test).toMatch(/^test.*some variants.*Windows \(windows-latest\)/);
    expect(integration).toMatch(/^integration.*can't run here.*services.*Docker \(docker build\)/);
  });

  it("explains a job that follows pick but can't run here", async () => {
    const panel = await panelFor(
      oneFile({
        state: "needs_fix",
        problems: [problem({ code: "cannot_run_here", job: "integration", line: 17 })],
        jobs: [
          job("integration", {
            placement: "follows_pick",
            blockers: [{ code: "container", detail: null }],
          }),
        ],
      }),
    );

    expect(text(panel, "[data-problem]")).toMatch(/"integration".*container/);
  });

  it("offers to change a file whose jobs can run here", async () => {
    const result = oneFile({ state: "not_set_up" });
    const setup = { refusal: null, jobs: [{ id: "test", choice: "available" as const }] };
    const panel = await panelFor({
      ...result,
      workflows: result.workflows.map((file) => ({ ...file, setup })),
    });

    expect(panel.querySelector<HTMLInputElement>("details input")?.value).toBe("test");
  });

  it("says which files were not checked", async () => {
    const panel = await panelFor({
      state: null,
      workflows: [{ name: "huge.yml", outcome: { skipped: "too_large" }, setup: null }],
    });

    expect(text(panel, "[data-check-state]")).toBe("Not checked");
    expect(text(panel, "details")).toMatch(/huge\.yml.*too large/);
  });

  it("shows file content as text, never as HTML", async () => {
    const markup = "<img src=x onerror=alert(1)>";
    const panel = await panelFor(
      oneFile(
        {
          state: "needs_fix",
          problems: [problem({ code: "invalid_yaml", line: 1, detail: markup })],
          jobs: [job(markup)],
        },
        markup,
      ),
    );

    expect(panel.querySelector("img")).toBeNull();
    expect(panel.textContent).toContain(markup);
  });
});

describe("checking", () => {
  it("says why a check failed and can try again", async () => {
    const check = vi
      .fn(async () => oneFile({}))
      .mockRejectedValueOnce("the Backyard worker is too old");
    const panel = checksWith(check).panel(5, "octo/one");
    await flush();
    expect(text(panel, "[data-check-state]")).toBe("Not checked");
    expect(text(panel, "[data-check-summary]")).toContain("the Backyard worker is too old");

    againButton(panel)?.click();
    await flush();

    expect(text(panel, "[data-check-state]")).toBe("Ready");
    expect(check).toHaveBeenCalledTimes(2);
  });

  it("names the repository on its button", async () => {
    const panel = await panelFor(oneFile({}));

    expect(againButton(panel)?.getAttribute("aria-label")).toBe("Check again: octo/one");
  });

  it("ignores the button while a check runs", async () => {
    const check = vi.fn(() => new Promise<RepositoryCheck>(() => {}));
    const panel = checksWith(check).panel(5, "octo/one");
    expect(text(panel, "[data-check-state]")).toBe("Checking");

    againButton(panel)?.click();

    expect(check).toHaveBeenCalledOnce();
  });

  it("keeps the result when the list is drawn again", async () => {
    const check = vi.fn(async () => oneFile({}));
    const checks = checksWith(check);
    const first = checks.panel(5, "octo/one");
    await flush();

    expect(checks.panel(5, "octo/one")).toBe(first);
    expect(check).toHaveBeenCalledOnce();
  });

  it("checks a repository anew after it was unlinked", async () => {
    const check = vi.fn(async () => oneFile({}));
    const checks = checksWith(check);
    checks.panel(5, "octo/one");
    await flush();

    checks.keepOnly([]);
    checks.panel(5, "octo/one");
    await flush();

    expect(check).toHaveBeenCalledTimes(2);
  });

  it("runs three checks at a time", async () => {
    const finish: (() => void)[] = [];
    const check = vi.fn(
      () => new Promise<RepositoryCheck>((resolve) => finish.push(() => resolve(oneFile({})))),
    );
    const checks = checksWith(check);
    for (let i = 0; i < 5; i++) checks.panel(5, `octo/${i}`);
    expect(check).toHaveBeenCalledTimes(3);

    finish[0]?.();
    await flush();

    expect(check).toHaveBeenCalledTimes(4);
  });

  it("doesn't check a repository that was unlinked while it waited", async () => {
    const finish: (() => void)[] = [];
    const check = vi.fn(
      (_installationId: number, _repository: string) =>
        new Promise<RepositoryCheck>((resolve) => finish.push(() => resolve(oneFile({})))),
    );
    const checks = checksWith(check);
    for (const name of ["a", "b", "c", "gone", "kept"]) checks.panel(5, `octo/${name}`);

    checks.keepOnly([{ installationId: 5, repositories: ["octo/kept"] }]);
    finish[0]?.();
    await flush();

    const checked = check.mock.calls.map(([, repository]) => repository);
    expect(checked).toEqual(["octo/a", "octo/b", "octo/c", "octo/kept"]);
  });

  it("checks 25 repositories on its own and the others on request", async () => {
    const check = vi.fn(async () => oneFile({}));
    const checks = checksWith(check);
    const panels = Array.from({ length: 26 }, (_, i) => checks.panel(5, `octo/${i}`));
    await flush();
    expect(check).toHaveBeenCalledTimes(25);
    const last = panels[25] as HTMLElement;
    expect(text(last, "[data-check-state]")).toBe("Not checked");
    expect(text(last, "button")).toBe("Check");

    againButton(last)?.click();
    await flush();

    expect(text(last, "[data-check-state]")).toBe("Ready");
  });
});
