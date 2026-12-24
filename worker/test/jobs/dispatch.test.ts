import { describe, expect, it, vi } from "vitest";
import type { WorkflowJobEvent } from "../../src/github/workflow-job";
import { type DispatchDependencies, dispatchJobEvent } from "../../src/jobs/dispatch";

const event = (overrides: Partial<WorkflowJobEvent> = {}): WorkflowJobEvent => ({
    action: "queued",
    jobId: 9001,
    runId: 42,
    runAttempt: 1,
    runnerLabel: "backyard-42",
    details: {},
    repository: { id: 7, fullName: "octo/repo" },
    installationId: 555,
    ...overrides,
});

function setup(overrides: Partial<DispatchDependencies> = {}) {
    const device = {
        approvedRun: vi.fn(async () => ({
            runId: 42,
            repository: "octo/repo",
            triggeringActor: "octocat",
            image: "ghcr.io/x/y:1",
        })),
        isOnline: vi.fn(async () => true),
        pushJob: vi.fn(async () => true),
        jobStatusChanged: vi.fn(async () => true),
        trackJob: vi.fn(async () => {}),
        untrackJob: vi.fn(async () => {}),
    };
    const deps: DispatchDependencies = {
        getLink: vi.fn(async () => ({ installationId: 555, deviceId: "device-1", ownerId: 1001 })),
        device: vi.fn(() => device),
        createJitConfig: vi.fn(async () => ({ runnerId: 23, jitConfig: "encoded-jit-config" })),
        deleteRunner: vi.fn(async () => {}),
        recoverRun: vi.fn(async () => {}),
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
            jobId: 9001,
            runAttempt: 1,
            repository: "octo/repo",
            triggeringActor: "octocat",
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
            expect(device.jobStatusChanged).toHaveBeenCalledWith({
                action,
                runId: 42,
                jobId: 9001,
                runAttempt: 1,
                repository: "octo/repo",
            });
            expect(deps.createJitConfig).not.toHaveBeenCalled();
        },
    );

    it("tells the device what the job is about, with the job and with its progress", async () => {
        const { deps, device } = setup();
        const details = { name: "test (22)", workflow: "CI", branch: "main", commit: "0123abc" };

        await dispatchJobEvent(event({ details, runAttempt: 2 }), deps);

        const expected = expect.objectContaining({ ...details, runAttempt: 2 });
        expect(device.pushJob).toHaveBeenCalledWith(expected);
        expect(device.jobStatusChanged).toHaveBeenCalledWith(expected);
    });

    it("passes on how and when a job ended", async () => {
        const { deps, device } = setup();
        const ended = { conclusion: "failure", startedAt: 1_000, completedAt: 61_000 };

        await dispatchJobEvent(event({ action: "completed", ...ended }), deps);

        expect(device.jobStatusChanged).toHaveBeenCalledWith(expect.objectContaining(ended));
    });

    it("also forwards the queued status", async () => {
        const { deps, device } = setup();

        await dispatchJobEvent(event(), deps);

        expect(device.jobStatusChanged).toHaveBeenCalledWith(
            expect.objectContaining({ action: "queued" }),
        );
    });

    const run = { runId: 42, repository: "octo/repo", installationId: 555 };

    it("tracks a job handed to the device", async () => {
        const { deps, device } = setup();

        await dispatchJobEvent(event(), deps);

        expect(device.trackJob).toHaveBeenCalledWith({ ...run, jobId: 9001, runAttempt: 1 });
        expect(device.untrackJob).not.toHaveBeenCalled();
        expect(deps.recoverRun).not.toHaveBeenCalled();
    });

    it("tracks the job before the device can start it", async () => {
        // The job's in_progress (or completed) webhook can arrive as soon as the device has the
        // config. Tracking it afterwards would leave it looking "never started", and the start
        // watchdog would cancel and re-run a healthy run.
        const { deps, device } = setup();

        await dispatchJobEvent(event(), deps);

        const [tracked] = device.trackJob.mock.invocationCallOrder;
        const [pushed] = device.pushJob.mock.invocationCallOrder;
        expect(tracked).toBeLessThan(pushed ?? 0);
    });

    it("cancels a queued run pick didn't approve, without re-running it", async () => {
        const { deps, device } = setup();
        device.approvedRun.mockResolvedValue(undefined as never);

        await dispatchJobEvent(event(), deps);

        expect(deps.recoverRun).toHaveBeenCalledWith({ ...run, rerun: false });
    });

    it("cancels a queued backyard job of an installation that isn't linked", async () => {
        const { deps } = setup({ getLink: vi.fn(async () => undefined) });

        await dispatchJobEvent(event(), deps);

        expect(deps.recoverRun).toHaveBeenCalledWith({ ...run, rerun: false });
    });

    it("doesn't touch runs for progress events of unlinked installations", async () => {
        const { deps } = setup({ getLink: vi.fn(async () => undefined) });

        await dispatchJobEvent(event({ action: "completed" }), deps);

        expect(deps.recoverRun).not.toHaveBeenCalled();
    });

    it("re-runs on GitHub when the device is offline", async () => {
        const { deps, device } = setup();
        device.isOnline.mockResolvedValue(false);

        await dispatchJobEvent(event(), deps);

        expect(deps.recoverRun).toHaveBeenCalledWith({
            ...run,
            rerun: true,
            move: { fromAttempt: 1, reason: "device_lost" },
        });
    });

    it("re-runs on GitHub when the device disappears before getting the job", async () => {
        const { deps, device } = setup();
        device.pushJob.mockResolvedValue(false);

        await dispatchJobEvent(event(), deps);

        expect(deps.recoverRun).toHaveBeenCalledWith({
            ...run,
            rerun: true,
            move: { fromAttempt: 1, reason: "device_lost" },
        });
        expect(device.untrackJob).toHaveBeenCalledWith(9001);
    });

    it("re-runs on GitHub when the runner can't be created", async () => {
        const { deps } = setup({
            createJitConfig: vi.fn(async () => {
                throw new Error("GitHub API answered 502");
            }),
        });

        expect(await dispatchJobEvent(event(), deps)).toBe("failed");
        expect(deps.recoverRun).toHaveBeenCalledWith({
            ...run,
            rerun: true,
            move: { fromAttempt: 1, reason: "no_runner" },
        });
    });

    describe("re-runs by someone else", () => {
        it("are allowed by default", async () => {
            const { deps } = setup();

            expect(await dispatchJobEvent(event({ runAttempt: 2 }), deps)).toBe("dispatched");
        });

        it("can be refused when the owner didn't trigger the attempt", async () => {
            const triggeringActor = vi.fn(async () => 2002);
            const { deps } = setup({ triggeringActor });

            expect(await dispatchJobEvent(event({ runAttempt: 2 }), deps)).toBe("not_approved");
            expect(triggeringActor).toHaveBeenCalledWith("octo/repo", 42);
            expect(deps.createJitConfig).not.toHaveBeenCalled();
            expect(deps.recoverRun).toHaveBeenCalledWith({ ...run, rerun: false });
        });

        it("are still run locally when the owner triggered them", async () => {
            const { deps } = setup({ triggeringActor: vi.fn(async () => 1001) });

            expect(await dispatchJobEvent(event({ runAttempt: 2 }), deps)).toBe("dispatched");
        });

        it("don't need a lookup for the first attempt", async () => {
            const triggeringActor = vi.fn(async () => 2002);
            const { deps } = setup({ triggeringActor });

            expect(await dispatchJobEvent(event(), deps)).toBe("dispatched");
            expect(triggeringActor).not.toHaveBeenCalled();
        });
    });
});
