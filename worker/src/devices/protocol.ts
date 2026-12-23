/**
 * WebSocket protocol between the worker and a device. All frames are JSON text.
 *
 *   worker → device: challenge, ready, pong, prepare, run_refused, job, job_status
 *   device → worker: auth (signed challenge), ping (heartbeat), job_finished
 */

/** How often the device sends `ping`. */
export const HEARTBEAT_INTERVAL_MS = 20_000;
/** A device that sent nothing for this long is offline. */
export const OFFLINE_AFTER_MS = 3 * HEARTBEAT_INTERVAL_MS;
/** A socket must authenticate within this time. */
export const AUTH_TIMEOUT_MS = 10_000;

export const CloseCode = {
  Normal: 1000,
  AuthenticationFailed: 4001,
  Replaced: 4002,
  Timeout: 4003,
  UnsupportedData: 1003,
} as const;

/**
 * How a job ended on the device. `not_started` means the runner never came up (e.g. the image
 * couldn't be pulled), so the job is still waiting on GitHub; the worker re-runs it there.
 */
export type JobOutcome = "succeeded" | "failed" | "not_started";
const JOB_OUTCOMES: readonly string[] = ["succeeded", "failed", "not_started"];
const MAX_DETAIL_LENGTH = 1000;

export interface JobFinishedMessage {
  runId: number;
  jobId: number;
  outcome: JobOutcome;
  /** A short human-readable reason, e.g. the runner's exit code. */
  detail?: string;
}

export type DeviceMessage =
  | { type: "auth"; signature: string }
  | { type: "ping" }
  | ({ type: "job_finished" } & JobFinishedMessage);

/** A job for the device to run, see #7 for when `jitConfig` is set. */
export interface JobMessage {
  runId: number;
  jobId: number;
  repository: string;
  /** Login the job must be triggered by; the device checks it before any step runs. */
  triggeringActor?: string;
  labels: string[];
  image?: string;
  jitConfig?: string;
}

/** Progress of a job the device runs, forwarded from `workflow_job` webhooks. */
export interface JobStatusMessage {
  runId: number;
  jobId: number;
  repository: string;
  action: "queued" | "in_progress" | "completed";
  /** GitHub's result of a completed job, e.g. `success`. The runner exits with 0 either way. */
  conclusion?: string;
}

/** A run `pick` approved for this device; the device pre-pulls `image`. */
export interface RunApproval {
  runId: number;
  repository: string;
  /** Login of whoever triggered the approved run (absent in approvals stored before #13). */
  triggeringActor?: string;
  image?: string;
}

/** A run of one of the device's repositories that `pick` sent to GitHub. */
export interface RunRefusal {
  runId: number;
  repository: string;
  /** One of `pick`'s refusal reasons. Says nothing about who started the run. */
  reason: string;
}

/**
 * What this worker can tell a device that older ones couldn't. `ready` names it, so that the app
 * can tell a worker with nothing to say from one that is too old to say it.
 */
export const FEATURES = ["run_refused", "job_conclusion"] as const;

export type WorkerMessage =
  | { type: "challenge"; nonce: string }
  | { type: "ready"; features: readonly string[] }
  | { type: "pong" }
  | ({ type: "job" } & JobMessage)
  | ({ type: "job_status" } & JobStatusMessage)
  | ({ type: "prepare" } & RunApproval)
  | ({ type: "run_refused" } & RunRefusal);

/** What the device signs to answer a challenge. */
export const connectMessage = (deviceId: string, nonce: string) =>
  `backyard-ci:connect:${deviceId}:${nonce}`;

/** Parses a frame from the device; `null` for anything that isn't a known message. */
export function parseDeviceMessage(frame: string | ArrayBuffer): DeviceMessage | null {
  if (typeof frame !== "string") return null;
  let message: unknown;
  try {
    message = JSON.parse(frame);
  } catch {
    return null;
  }
  if (typeof message !== "object" || message === null) return null;

  const { type, signature, runId, jobId, outcome, detail } = message as Record<string, unknown>;
  if (type === "ping") return { type };
  if (type === "auth" && typeof signature === "string") return { type, signature };
  if (
    type === "job_finished" &&
    isId(runId) &&
    isId(jobId) &&
    typeof outcome === "string" &&
    JOB_OUTCOMES.includes(outcome) &&
    (detail === undefined || (typeof detail === "string" && detail.length <= MAX_DETAIL_LENGTH))
  ) {
    return {
      type,
      runId,
      jobId,
      outcome: outcome as JobOutcome,
      ...(detail === undefined ? {} : { detail }),
    };
  }
  return null;
}

const isId = (value: unknown): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value > 0;
