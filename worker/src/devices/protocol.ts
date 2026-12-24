import type { JobDetails } from "../github/workflow-job";
import type { MoveReason, PickReason } from "../pick/reasons";
import { shortened } from "../text";

/**
 * WebSocket protocol between the worker and a device. All frames are JSON text.
 *
 *   worker → device: challenge, ready, pong, prepare, run_refused, job, job_status, pause_state
 *   device → worker: auth (signed challenge), ping (heartbeat), job_finished, received, pause,
 *                    resume
 */

/** How often the device sends `ping`. */
export const HEARTBEAT_INTERVAL_MS = 20_000;
/** A device that sent nothing for this long is offline. */
export const OFFLINE_AFTER_MS = 3 * HEARTBEAT_INTERVAL_MS;
/** A socket must authenticate within this time. */
export const AUTH_TIMEOUT_MS = 10_000;

/**
 * How long a pause lasts unless the device renews it. A device that forgets about its pause must
 * not stay without jobs.
 */
export const PAUSE_LEASE_MS = 5 * 60_000;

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
/** Longer texts are cut. An older app sends the whole error of a job that didn't start. */
const MAX_DETAIL_LENGTH = 1000;
const MAX_DELIVERY_ID_LENGTH = 100;

export interface JobFinishedMessage {
    runId: number;
    jobId: number;
    outcome: JobOutcome;
    /** A short human-readable reason, e.g. the runner's exit code. */
    detail?: string;
}

/**
 * The device wants to take no new runs, because it is about to restart for an update. The answer
 * is a `pause_state` with the same `id`.
 */
export interface PauseMessage {
    id: number;
    /** Pause only if no approved run is still open, and otherwise change nothing. */
    onlyIfIdle: boolean;
}

/** The device has saved what a message with this `delivery` said, so the worker can forget it. */
export interface ReceivedMessage {
    delivery: string;
}

export type DeviceMessage =
    | { type: "auth"; signature: string }
    | { type: "ping" }
    | ({ type: "job_finished" } & JobFinishedMessage)
    | ({ type: "received" } & ReceivedMessage)
    | ({ type: "pause" } & PauseMessage)
    | { type: "resume" };

/** A job for the device to run, see #7 for when `jitConfig` is set. */
export interface JobMessage extends JobDetails {
    runId: number;
    jobId: number;
    /** 1 for the first attempt of the run, higher for re-runs. */
    runAttempt: number;
    repository: string;
    /** Login the job must be triggered by; the device checks it before any step runs. */
    triggeringActor?: string;
    labels: string[];
    image?: string;
    jitConfig?: string;
}

/** Progress of a job the device runs, forwarded from `workflow_job` webhooks. */
export interface JobStatusMessage extends JobDetails {
    runId: number;
    jobId: number;
    runAttempt: number;
    repository: string;
    action: "queued" | "in_progress" | "completed";
    /** GitHub's result of a completed job, e.g. `success`. The runner exits with 0 either way. */
    conclusion?: string;
    /** When a runner took the job, in ms. */
    startedAt?: number;
    /** When the job ended, in ms. */
    completedAt?: number;
}

/** What is kept of a completed job until the device has it: nothing that it knows, and no names. */
export type JobResult = Pick<
    JobStatusMessage,
    "runId" | "jobId" | "runAttempt" | "action" | "conclusion" | "startedAt" | "completedAt"
>;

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
    runAttempt: number;
    repository: string;
    /** The name of the workflow's file. Missing for a run that someone else started, or from a fork. */
    workflowFile?: string;
    /** Says nothing about who started the run. */
    reason: PickReason | MoveReason;
    /** Set if the run was moved: the attempt that was meant for the device. */
    movedFrom?: number;
}

/** A refusal can wait for the device for days, so it says when it was. */
export type RefusalNews = RunRefusal & {
    /** In ms. */
    refusedAt: number;
};

/** The answer to a `pause`. */
export interface PauseState {
    id: number;
    paused: boolean;
    /** Approved runs that may still send jobs to the device. */
    openRuns: number;
}

/**
 * What this worker can do that older ones couldn't. `ready` names it, so that the app can tell a
 * worker with nothing to say from one that is too old to say it, and never sends a `pause` or a
 * `received` to a worker that would close the connection over it.
 */
export const FEATURES = ["run_refused", "job_conclusion", "pause", "deliveries"] as const;

/**
 * News for the device that is kept until the device says that it has it. Another kind of news
 * joins by adding its message here.
 */
export type KeptMessage =
    ({ type: "job_status" } & JobResult) | ({ type: "run_refused" } & RefusalNews);

/** Names a kept message, so that the device can confirm it with `received`. */
interface Delivery {
    delivery?: string;
}

export type WorkerMessage =
    | { type: "challenge"; nonce: string }
    | { type: "ready"; features: readonly string[] }
    | { type: "pong" }
    | ({ type: "job" } & JobMessage)
    | ({ type: "job_status" } & JobStatusMessage & Delivery)
    | (KeptMessage & Delivery)
    | ({ type: "prepare" } & RunApproval)
    | ({ type: "pause_state" } & PauseState);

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

    const { type, signature, runId, jobId, outcome, detail, id, onlyIfIdle, delivery } =
        message as Record<string, unknown>;
    if (type === "ping" || type === "resume") return { type };
    if (type === "pause" && isId(id) && isOptionalBoolean(onlyIfIdle)) {
        return { type, id, onlyIfIdle: onlyIfIdle ?? false };
    }
    if (
        type === "received" &&
        typeof delivery === "string" &&
        delivery.length <= MAX_DELIVERY_ID_LENGTH
    ) {
        return { type, delivery };
    }
    if (type === "auth" && typeof signature === "string") return { type, signature };
    if (
        type === "job_finished" &&
        isId(runId) &&
        isId(jobId) &&
        typeof outcome === "string" &&
        JOB_OUTCOMES.includes(outcome) &&
        (detail === undefined || typeof detail === "string")
    ) {
        return {
            type,
            runId,
            jobId,
            outcome: outcome as JobOutcome,
            ...(detail === undefined ? {} : { detail: shortened(detail, MAX_DETAIL_LENGTH) }),
        };
    }
    return null;
}

const isId = (value: unknown): value is number =>
    typeof value === "number" && Number.isSafeInteger(value) && value > 0;

const isOptionalBoolean = (value: unknown): value is boolean | undefined =>
    value === undefined || typeof value === "boolean";
