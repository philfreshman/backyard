import { describe, expect, it } from "vitest";
import { parseWorkflowJobEvent } from "../../src/github/workflow-job";

const payload = (overrides: { action?: string; labels?: string[] } = {}) => ({
  action: overrides.action ?? "queued",
  workflow_job: {
    id: 9001,
    run_id: 42,
    run_attempt: 1,
    labels: overrides.labels ?? ["backyard-42"],
    steps: [{ name: "secret step output we must not keep" }],
  },
  repository: { id: 7, full_name: "octo/repo", private: true },
  installation: { id: 555 },
  sender: { id: 1, login: "octocat" },
});

describe("parseWorkflowJobEvent", () => {
  it.each(["queued", "in_progress", "completed"])("parses a %s backyard job", (action) => {
    expect(parseWorkflowJobEvent("workflow_job", payload({ action }))).toEqual({
      action,
      jobId: 9001,
      runId: 42,
      runAttempt: 1,
      runnerLabel: "backyard-42",
      repository: { id: 7, fullName: "octo/repo" },
      installationId: 555,
    });
  });

  it("reads how a completed job ended", () => {
    const completed = payload({ action: "completed" });
    const event = (conclusion: unknown) =>
      parseWorkflowJobEvent("workflow_job", {
        ...completed,
        workflow_job: { ...completed.workflow_job, conclusion },
      });

    expect(event("failure")?.conclusion).toBe("failure");
    // Only informs the user, so an odd value must not keep the event from being handled.
    expect(event(null)).toEqual(expect.not.objectContaining({ conclusion: expect.anything() }));
    expect(event({ odd: true })?.conclusion).toBeUndefined();
  });

  it("reads the run attempt of a re-run", () => {
    const rerun = payload();
    rerun.workflow_job.run_attempt = 2;

    expect(parseWorkflowJobEvent("workflow_job", rerun)?.runAttempt).toBe(2);
  });

  it("treats a missing run attempt as the first", () => {
    const { run_attempt: _, ...job } = payload().workflow_job;

    expect(
      parseWorkflowJobEvent("workflow_job", { ...payload(), workflow_job: job })?.runAttempt,
    ).toBe(1);
  });

  it("finds the backyard label among other labels", () => {
    const event = parseWorkflowJobEvent(
      "workflow_job",
      payload({ labels: ["self-hosted", "backyard-42"] }),
    );

    expect(event?.runnerLabel).toBe("backyard-42");
  });

  it("ignores jobs without a backyard label", () => {
    expect(
      parseWorkflowJobEvent("workflow_job", payload({ labels: ["ubuntu-latest"] })),
    ).toBeNull();
  });

  it("ignores labels that only contain the prefix", () => {
    expect(
      parseWorkflowJobEvent("workflow_job", payload({ labels: ["my-backyard-42", "backyard-"] })),
    ).toBeNull();
  });

  it("ignores a backyard label that belongs to another run", () => {
    // A job can only use the runner minted for its own run.
    expect(parseWorkflowJobEvent("workflow_job", payload({ labels: ["backyard-41"] }))).toBeNull();
  });

  it("ignores other workflow_job actions", () => {
    expect(parseWorkflowJobEvent("workflow_job", payload({ action: "waiting" }))).toBeNull();
  });

  it("ignores other events", () => {
    expect(parseWorkflowJobEvent("ping", { zen: "Keep it logically awesome." })).toBeNull();
    expect(parseWorkflowJobEvent(null, payload())).toBeNull();
  });

  it("rejects a workflow_job payload missing required fields", () => {
    expect(() =>
      parseWorkflowJobEvent("workflow_job", {
        action: "queued",
        workflow_job: { labels: ["backyard-1"] },
      }),
    ).toThrow(/malformed/);
  });
});
