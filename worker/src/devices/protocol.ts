/**
 * WebSocket protocol between the worker and a device. All frames are JSON text.
 *
 *   worker → device: challenge, ready, pong, prepare, job, job_status
 *   device → worker: auth (signed challenge), ping (heartbeat)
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

export type DeviceMessage = { type: "auth"; signature: string } | { type: "ping" };

/** A job for the device to run, see #7 for when `jitConfig` is set. */
export interface JobMessage {
  runId: number;
  repository: string;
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
}

/** A run `pick` approved for this device; the device pre-pulls `image`. */
export interface RunApproval {
  runId: number;
  repository: string;
  image?: string;
}

export type WorkerMessage =
  | { type: "challenge"; nonce: string }
  | { type: "ready" }
  | { type: "pong" }
  | ({ type: "job" } & JobMessage)
  | ({ type: "job_status" } & JobStatusMessage)
  | ({ type: "prepare" } & RunApproval);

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

  const { type, signature } = message as Record<string, unknown>;
  if (type === "ping") return { type };
  if (type === "auth" && typeof signature === "string") return { type, signature };
  return null;
}
