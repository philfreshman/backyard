import { describe, expect, it, vi } from "vitest";
import type { WorkflowJobEvent } from "../../src/github/workflow-job";
import { type DispatchDependencies, dispatchJobEvent } from "../../src/jobs/dispatch";

const event = (overrides: Partial<WorkflowJobEvent> = {}): WorkflowJobEvent => ({
  action: "queued",
  jobId: 9001,
  runId: 42,
  runnerLabel: "backyard-42",
  repository: { id: 7, fullName: "octo/repo" },
  installationId: 555,
  ...overrides,
});

function setup(overrides: Partial<DispatchDependencies> = {}) {
  const device = {
    approvedRun: vi.fn(async () => ({
      runId: 42,
      repository: "octo/repo",
      image: "ghcr.io/x/y:1",
    })),
    isOnline: vi.fn(async () => true),
    pushJob: vi.fn(async () => true),
    pushJobStatus: vi.fn(async () => true),
  };
  const deps: DispatchDependencies = {
    getLink: vi.fn(async () => ({ installationId: 555, deviceId: "device-1", ownerId: 1001 })),
    device: vi.fn(() => device),
    createJitConfig: vi.fn(async () => ({ runnerId: 23, jitConfig: "encoded-jit-config" })),
    deleteRunner: vi.fn(async () => {}),
    ...overrides,
  };
  return { deps, device };
}

describe("dispatchJobEvent", () => {
  it("creates a JIT runner for a queued job of an approved run and sends it to the device", async () => {
    const { deps, device } = setup();

    expect(await dispatchJobEvent(event(), deps)).toBe("dispatched");

    expect(deps.createJitConfig).toHaveBeenCalledWith({
      installationId: 555,
      repository: "octo/repo",
      runnerName: "backyard-42-9001",
      label: "backyard-42",
    });
    expect(device.pushJob).toHaveBeenCalledWith({
      runId: 42,
      repository: "octo/repo",
      labels: ["backyard-42"],
      image: "ghcr.io/x/y:1",
      jitConfig: "encoded-jit-config",
    });
  });

  it("sends no image when the approval has none", async () => {
    const { deps, device } = setup();
    device.approvedRun.mockResolvedValue({ runId: 42, repository: "octo/repo" } as never);

    await dispatchJobEvent(event(), deps);

    expect(device.pushJob).toHaveBeenCalledWith(
      expect.not.objectContaining({ image: expect.anything() }),
    );
  });

  it("never creates a runner for a run pick didn't approve", async () => {
    const { deps, device } = setup();
    device.approvedRun.mockResolvedValue(undefined as never);

    expect(await dispatchJobEvent(event(), deps)).toBe("not_approved");
    expect(deps.createJitConfig).not.toHaveBeenCalled();
    expect(device.pushJob).not.toHaveBeenCalled();
  });

  it("never creates a runner when the approval is for another repository", async () => {
    const { deps, device } = setup();
    device.approvedRun.mockResolvedValue({ runId: 42, repository: "other/repo" } as never);

    expect(await dispatchJobEvent(event(), deps)).toBe("not_approved");
    expect(deps.createJitConfig).not.toHaveBeenCalled();
  });

  it("doesn't create a runner while the device is offline", async () => {
    const { deps, device } = setup();
    device.isOnline.mockResolvedValue(false);

    expect(await dispatchJobEvent(event(), deps)).toBe("device_offline");
    expect(deps.createJitConfig).not.toHaveBeenCalled();
  });

  it("reports the device offline when it disappears before the job is delivered", async () => {
    const { deps, device } = setup();
    device.pushJob.mockResolvedValue(false);

    expect(await dispatchJobEvent(event(), deps)).toBe("device_offline");
  });

  it("removes the runner it registered when the device couldn't get the config", async () => {
    // Otherwise an unused runner stays registered on the repository.
    const { deps, device } = setup();
    device.pushJob.mockResolvedValue(false);

    await dispatchJobEvent(event(), deps);

    expect(deps.deleteRunner).toHaveBeenCalledWith({
      installationId: 555,
      repository: "octo/repo",
      runnerId: 23,
    });
  });

  it("keeps the runner once the device has its config", async () => {
    const { deps } = setup();

    await dispatchJobEvent(event(), deps);

    expect(deps.deleteRunner).not.toHaveBeenCalled();
  });

  it("ignores installations that aren't linked", async () => {
    const { deps } = setup({ getLink: vi.fn(async () => undefined) });

    expect(await dispatchJobEvent(event(), deps)).toBe("not_linked");
    expect(deps.createJitConfig).not.toHaveBeenCalled();
  });

  it.each(["in_progress", "completed"] as const)(
    "only forwards the progress of a %s job",
    async (action) => {
      const { deps, device } = setup();

      expect(await dispatchJobEvent(event({ action }), deps)).toBe("status_forwarded");
      expect(device.pushJobStatus).toHaveBeenCalledWith({
        action,
        runId: 42,
        jobId: 9001,
        repository: "octo/repo",
      });
      expect(deps.createJitConfig).not.toHaveBeenCalled();
    },
  );

  it("also forwards the queued status", async () => {
    const { deps, device } = setup();

    await dispatchJobEvent(event(), deps);

    expect(device.pushJobStatus).toHaveBeenCalledWith(
      expect.objectContaining({ action: "queued" }),
    );
  });
});
