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
      details: {},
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

  it("reads what the job is about", () => {
    const { workflow_job, ...rest } = payload();
    const event = (fields: Record<string, unknown>) =>
      parseWorkflowJobEvent("workflow_job", {
        ...rest,
        workflow_job: { ...workflow_job, ...fields },
      });

    expect(
      event({
        name: "test (22)",
        workflow_name: "CI",
        head_branch: "main",
        head_sha: "0123456789abcdef0123456789abcdef01234567",
      })?.details,
    ).toEqual({
      name: "test (22)",
      workflow: "CI",
      branch: "main",
      commit: "0123456789abcdef0123456789abcdef01234567",
    });
    // Only informs the user, so an odd value must not keep the event from being handled.
    expect(event({ name: 7, workflow_name: null, head_branch: "" })?.details).toEqual({});
    expect(event({ name: "x".repeat(1000) })?.details.name).toHaveLength(255);
  });

  it("reads when a job ran, but only if a runner had it", () => {
    const { workflow_job, ...rest } = payload({ action: "completed" });
    const event = (runnerName: string | null, startedAt = "2026-12-24T10:00:00Z") =>
      parseWorkflowJobEvent("workflow_job", {
        ...rest,
        workflow_job: {
          ...workflow_job,
          runner_name: runnerName,
          started_at: startedAt,
          completed_at: "2026-12-24T10:01:30Z",
        },
      });

    expect(event("backyard-42-9001")).toMatchObject({
      startedAt: 1_798_106_400_000,
      completedAt: 1_798_106_490_000,
    });
    // GitHub names a start for a job that was cancelled in the queue, too.
    expect(event(null)).not.toHaveProperty("startedAt");
    expect(event("backyard-42-9001", "soon")).not.toHaveProperty("startedAt");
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
