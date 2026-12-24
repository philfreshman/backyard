import type { JobMessage, JobStatusMessage, RunApproval } from "../devices/protocol";
import type { JitRunner, JitRunnerRequest, RunnerRef } from "../github/app-client";
import type { WorkflowJobEvent } from "../github/workflow-job";
import type { Link } from "../links/store";
import type { TrackedJob } from "./active-jobs";
import type { RecoveryRequest } from "./recovery";

/** What happened to a job event. */
export type DispatchOutcome =
    "not_linked" | "status_forwarded" | "not_approved" | "device_offline" | "failed" | "dispatched";

export interface DispatchDependencies {
    getLink: (installationId: number) => Promise<Link | undefined>;
    device: (deviceId: string) => {
        approvedRun(runId: number): Promise<RunApproval | undefined>;
        isOnline(): Promise<boolean>;
        pushJob(job: JobMessage): Promise<boolean>;
        jobStatusChanged(status: JobStatusMessage): Promise<boolean>;
        trackJob(job: TrackedJob): Promise<void>;
        untrackJob(jobId: number): Promise<void>;
    };
    createJitConfig: (request: JitRunnerRequest) => Promise<JitRunner>;
    deleteRunner: (runner: RunnerRef) => Promise<void>;
    /** Cancels a run (and re-runs it on GitHub if `rerun`), so no job waits in the queue. */
    recoverRun: (request: RecoveryRequest) => Promise<void>;
    /**
     * Set to refuse re-runs (attempt > 1) that the owner didn't trigger: returns the run's
     * triggering actor ID. Leave unset to allow anyone's re-runs within the approval window.
     */
    triggeringActor?: (repository: string, runId: number) => Promise<number>;
}

/**
 * Handles a backyard `workflow_job` event. Every event's progress goes to the linked device.
 * A queued job either gets a JIT runner on the device, or its run is cancelled: refused runs
 * stay cancelled, runs the device can't take are re-run on GitHub (where `pick` falls back to
 * `ubuntu-latest`). No backyard job is left waiting for a runner.
 */
export async function dispatchJobEvent(
    event: WorkflowJobEvent,
    deps: DispatchDependencies,
): Promise<DispatchOutcome> {
    const repository = event.repository.fullName;
    const run = { runId: event.runId, repository, installationId: event.installationId };
    const queued = event.action === "queued";

    const link = await deps.getLink(event.installationId);
    if (!link) {
        if (queued) await deps.recoverRun({ ...run, rerun: false });
        return "not_linked";
    }
    const device = deps.device(link.deviceId);
    await device.jobStatusChanged({
        action: event.action,
        runId: event.runId,
        jobId: event.jobId,
        runAttempt: event.runAttempt,
        repository,
        ...event.details,
        ...(event.conclusion ? { conclusion: event.conclusion } : {}),
        ...(event.startedAt === undefined ? {} : { startedAt: event.startedAt }),
        ...(event.completedAt === undefined ? {} : { completedAt: event.completedAt }),
    });
    if (!queued) return "status_forwarded";

    const approval = await approvedFor(event, link, device, deps);
    if (!approval) {
        await deps.recoverRun({ ...run, rerun: false });
        return "not_approved";
    }

    let outcome: DispatchOutcome;
    try {
        outcome = await startOnDevice(event, approval, device, deps);
    } catch (error) {
        console.error(`dispatching job ${event.jobId} failed`, error);
        outcome = "failed";
    }
    if (outcome !== "dispatched") {
        const reason = outcome === "device_offline" ? "device_lost" : "no_runner";
        await deps.recoverRun({
            ...run,
            rerun: true,
            move: { fromAttempt: event.runAttempt, reason },
        });
    }
    return outcome;
}

/** The approval `pick` gave this run for this repository, honoring the re-run policy. */
async function approvedFor(
    event: WorkflowJobEvent,
    link: Link,
    device: ReturnType<DispatchDependencies["device"]>,
    { triggeringActor }: DispatchDependencies,
): Promise<RunApproval | undefined> {
    const approval = await device.approvedRun(event.runId);
    if (approval?.repository !== event.repository.fullName) return undefined;
    if (event.runAttempt > 1 && triggeringActor) {
        const actor = await triggeringActor(event.repository.fullName, event.runId);
        if (actor !== link.ownerId) return undefined;
    }
    return approval;
}

async function startOnDevice(
    event: WorkflowJobEvent,
    approval: RunApproval,
    device: ReturnType<DispatchDependencies["device"]>,
    { createJitConfig, deleteRunner }: DispatchDependencies,
): Promise<DispatchOutcome> {
    if (!(await device.isOnline())) return "device_offline";
    const repository = event.repository.fullName;

    const { runnerId, jitConfig } = await createJitConfig({
        installationId: event.installationId,
        repository,
        runnerName: `${event.runnerLabel}-${event.jobId}`,
        label: event.runnerLabel,
    });
    // Tracked before the device has the config, so its in_progress/completed webhooks always find it.
    await device.trackJob({
        jobId: event.jobId,
        runId: event.runId,
        runAttempt: event.runAttempt,
        repository,
        installationId: event.installationId,
    });
    const delivered = await device.pushJob({
        runId: event.runId,
        jobId: event.jobId,
        runAttempt: event.runAttempt,
        repository,
        ...event.details,
        ...(approval.triggeringActor ? { triggeringActor: approval.triggeringActor } : {}),
        labels: [event.runnerLabel],
        ...(approval.image ? { image: approval.image } : {}),
        jitConfig,
    });
    if (delivered) return "dispatched";

    // Nobody can start this runner now; don't leave it registered on the repository.
    await device.untrackJob(event.jobId);
    await deleteRunner({ installationId: event.installationId, repository, runnerId });
    return "device_offline";
}
