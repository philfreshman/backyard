import type { JobMessage, JobStatusMessage, RunApproval } from "../devices/protocol";
import type { JitRunner, JitRunnerRequest, RunnerRef } from "../github/app-client";
import type { WorkflowJobEvent } from "../github/workflow-job";
import type { Link } from "../links/store";

/** What happened to a job event; #8 acts on `not_approved` and `device_offline`. */
export type DispatchOutcome =
  "not_linked" | "status_forwarded" | "not_approved" | "device_offline" | "dispatched";

export interface DispatchDependencies {
  getLink: (installationId: number) => Promise<Link | undefined>;
  device: (deviceId: string) => {
    approvedRun(runId: number): Promise<RunApproval | undefined>;
    isOnline(): Promise<boolean>;
    pushJob(job: JobMessage): Promise<boolean>;
    pushJobStatus(status: JobStatusMessage): Promise<boolean>;
  };
  createJitConfig: (request: JitRunnerRequest) => Promise<JitRunner>;
  deleteRunner: (runner: RunnerRef) => Promise<void>;
}

/**
 * Handles a backyard `workflow_job` event: forwards its progress to the linked device and, for a
 * queued job of a run `pick` approved, creates a JIT runner and sends its config to the device.
 */
export async function dispatchJobEvent(
  event: WorkflowJobEvent,
  { getLink, device: deviceFor, createJitConfig, deleteRunner }: DispatchDependencies,
): Promise<DispatchOutcome> {
  const link = await getLink(event.installationId);
  if (!link) return "not_linked";
  const device = deviceFor(link.deviceId);
  const repository = event.repository.fullName;

  await device.pushJobStatus({
    action: event.action,
    runId: event.runId,
    jobId: event.jobId,
    repository,
  });
  if (event.action !== "queued") return "status_forwarded";

  const approval = await device.approvedRun(event.runId);
  if (approval?.repository !== repository) return "not_approved";
  if (!(await device.isOnline())) return "device_offline";

  const { runnerId, jitConfig } = await createJitConfig({
    installationId: event.installationId,
    repository,
    runnerName: `${event.runnerLabel}-${event.jobId}`,
    label: event.runnerLabel,
  });
  const delivered = await device.pushJob({
    runId: event.runId,
    repository,
    labels: [event.runnerLabel],
    ...(approval.image ? { image: approval.image } : {}),
    jitConfig,
  });
  if (delivered) return "dispatched";

  // Nobody can start this runner now; don't leave it registered on the repository.
  await deleteRunner({ installationId: event.installationId, repository, runnerId });
  return "device_offline";
}
