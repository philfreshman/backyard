import { describe, expect, it, vi } from "vitest";
import {
  type DeviceMessage,
  FEATURES,
  type JobMessage,
  type JobStatusMessage,
  parseDeviceMessage,
  type RunApproval,
  type WorkerMessage,
} from "../../src/devices/protocol";
import { parseWorkflowJobEvent } from "../../src/github/workflow-job";
import { type DispatchDependencies, dispatchJobEvent } from "../../src/jobs/dispatch";
import examples from "./example-messages.json";

/** What the app writes. A type without an example doesn't pass the type check. */
const FROM_DEVICE: Record<DeviceMessage["type"], Record<string, object>> = examples.deviceToWorker;

type Examples<Message> = Record<string, Message>;

const STARTED = "2026-12-24T10:00:00Z";
const ENDED = "2026-12-24T10:01:30Z";
const STARTED_MS = 1_798_106_400_000;
const ENDED_MS = 1_798_106_490_000;
/** How some of GitHub's services write "no time". */
const NO_TIME = "0001-01-01T00:00:00Z";

/** How JSON writes one. The app can't read it. */
const HALF_CHARACTER = /\\ud[89a-f]/;

const DETAILS = {
  name: "test (22)",
  workflow_name: "CI",
  head_branch: "main",
  head_sha: "0123456789abcdef0123456789abcdef01234567",
};

/** What the worker sends to the device after a webhook for a job of an approved run. */
async function sentAfterWebhook(
  action: string,
  job: Record<string, unknown> = {},
  approval: Partial<RunApproval> = {},
) {
  const jobs: JobMessage[] = [];
  const statuses: JobStatusMessage[] = [];
  const device: ReturnType<DispatchDependencies["device"]> = {
    approvedRun: async () => ({ runId: 42, repository: "octo/repo", ...approval }),
    isOnline: async () => true,
    pushJob: async (message) => jobs.push(message) > 0,
    jobStatusChanged: async (message) => statuses.push(message) > 0,
    trackJob: vi.fn(),
    untrackJob: vi.fn(),
  };
  const event = parseWorkflowJobEvent("workflow_job", {
    action,
    workflow_job: { id: 9001, run_id: 42, labels: ["backyard-42"], ...job },
    repository: { id: 7, full_name: "octo/repo" },
    installation: { id: 555 },
  });
  if (!event) throw new Error("the worker ignores this webhook");
  await dispatchJobEvent(event, {
    getLink: async () => ({ installationId: 555, deviceId: "device-1", ownerId: 1001 }),
    device: () => device,
    createJitConfig: async () => ({ runnerId: 23, jitConfig: "a credential for one job" }),
    deleteRunner: vi.fn(),
    recoverRun: vi.fn(),
  });
  return { jobs, statuses };
}

async function jobAfterWebhook(job?: Record<string, unknown>, approval?: Partial<RunApproval>) {
  const { jobs } = await sentAfterWebhook("queued", job, approval);
  if (!jobs[0]) throw new Error("the worker sent no job");
  return { type: "job", ...jobs[0] } as const;
}

async function statusAfterWebhook(action: string, job?: Record<string, unknown>) {
  const { statuses } = await sentAfterWebhook(action, job);
  if (!statuses[0]) throw new Error("the worker sent no status");
  return { type: "job_status", ...statuses[0] } as const;
}

/** What the worker sends. A type that is missing here doesn't pass the type check. */
const TO_DEVICE: {
  [Type in WorkerMessage["type"]]: Examples<Extract<WorkerMessage, { type: Type }>>;
} = {
  challenge: { "after connecting": { type: "challenge", nonce: "a random text" } },
  ready: { "with what this worker can do": { type: "ready", features: FEATURES } },
  pong: { "the answer to a heartbeat": { type: "pong" } },
  prepare: {
    "with an image": {
      type: "prepare",
      runId: 42,
      repository: "octo/repo",
      triggeringActor: "octocat",
      image: "node:22",
    },
    "without an image": { type: "prepare", runId: 42, repository: "octo/repo" },
  },
  run_refused: {
    "the owner's run, moved from the device": {
      type: "run_refused",
      runId: 42,
      runAttempt: 2,
      repository: "octo/repo",
      workflowFile: "ci.yml",
      reason: "device_lost",
      movedFrom: 1,
      refusedAt: STARTED_MS,
      delivery: "run:42:2",
    },
    "someone else's run": {
      type: "run_refused",
      runId: 43,
      runAttempt: 1,
      repository: "octo/repo",
      reason: "actor_not_owner",
      refusedAt: STARTED_MS,
      delivery: "run:43:1",
    },
  },
  job: {
    "with everything": await jobAfterWebhook(
      { ...DETAILS, run_attempt: 2 },
      { triggeringActor: "octocat", image: "node:22" },
    ),
    "with only what every job has": await jobAfterWebhook(),
    "with a name cut in the middle of an emoji": await jobAfterWebhook({
      name: `${"x".repeat(254)}🚀 and more`,
    }),
  },
  job_status: {
    queued: await statusAfterWebhook("queued"),
    "in progress": await statusAfterWebhook("in_progress", {
      name: "test (22)",
      runner_name: "backyard-42-9001",
      started_at: STARTED,
    }),
    "completed, with everything": {
      ...(await statusAfterWebhook("completed", {
        ...DETAILS,
        run_attempt: 2,
        conclusion: "failure",
        runner_name: "backyard-42-9001",
        started_at: STARTED,
        completed_at: ENDED,
      })),
      delivery: "job:9001",
    },
    "completed, with a date before 1970 from GitHub": await statusAfterWebhook("completed", {
      conclusion: "cancelled",
      runner_name: "backyard-42-9001",
      started_at: NO_TIME,
      completed_at: ENDED,
    }),
    "a result that waited for the device": {
      type: "job_status",
      runId: 42,
      jobId: 9001,
      runAttempt: 1,
      action: "completed",
      conclusion: "success",
      startedAt: STARTED_MS,
      completedAt: ENDED_MS,
      delivery: "job:9001",
    },
  },
  pause_state: {
    paused: { type: "pause_state", id: 1, paused: true, openRuns: 0 },
    "not paused": { type: "pause_state", id: 2, paused: false, openRuns: 2 },
  },
};

/** The app's tests read the same file (`desktop/core/tests/example_messages.rs`). */
describe("the example messages that app and worker share", () => {
  const written = Object.entries(FROM_DEVICE).flatMap(([type, cases]) =>
    Object.entries(cases).map(([name, message]) => ({ type, name, message })),
  );

  it.each(written)("has the worker understand $type from the app: $name", ({ message }) => {
    expect(parseDeviceMessage(JSON.stringify(message))).toEqual(message);
  });

  it.each(Object.entries(TO_DEVICE))("has what the worker sends as %s", (type, sent) => {
    const shared = examples.workerToDevice[type as WorkerMessage["type"]];

    // Through JSON, as on the way to the app.
    const json = JSON.stringify(sent);
    // First, because the test runner can't print the difference with half a character in it.
    expect(json).not.toMatch(HALF_CHARACTER);
    expect(shared).toEqual(JSON.parse(json));
  });

  it("has no message that the worker doesn't send, and one for each type", () => {
    expect(Object.keys(examples.workerToDevice).sort()).toEqual(Object.keys(TO_DEVICE).sort());
    for (const cases of [...Object.values(FROM_DEVICE), ...Object.values(TO_DEVICE)]) {
      expect(Object.keys(cases)).not.toEqual([]);
    }
  });
});
