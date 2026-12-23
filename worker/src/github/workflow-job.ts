/** `workflow_job` actions backyard-ci reacts to. */
const HANDLED_ACTIONS = ["queued", "in_progress", "completed"] as const;

export type WorkflowJobAction = (typeof HANDLED_ACTIONS)[number];

/** The few fields of a `workflow_job` delivery the worker needs. Nothing else is kept. */
export interface WorkflowJobEvent {
  action: WorkflowJobAction;
  jobId: number;
  runId: number;
  /** 1 for the first attempt, higher for re-runs. */
  runAttempt: number;
  runnerLabel: string;
  /** GitHub's result of a completed job, e.g. `success` or `failure`. */
  conclusion?: string;
  repository: { id: number; fullName: string };
  installationId: number;
}

const LABEL_PREFIX = "backyard-";

/** The runner label the `pick` endpoint hands out for a run, e.g. `backyard-42`. */
const runnerLabelFor = (runId: number) => `${LABEL_PREFIX}${runId}`;

export class MalformedPayloadError extends Error {}

/**
 * Extracts a backyard job event from a webhook delivery.
 * Returns `null` for anything backyard-ci ignores: other events, other actions and jobs without
 * the `backyard-<run_id>` label of their own run.
 */
export function parseWorkflowJobEvent(
  eventName: string | null,
  payload: unknown,
): WorkflowJobEvent | null {
  if (eventName !== "workflow_job" || !isRecord(payload)) return null;
  if (!isHandledAction(payload.action)) return null;

  const job = record(payload.workflow_job, "workflow_job");
  const labels = job.labels;
  if (!Array.isArray(labels)) throw malformed("workflow_job.labels");

  const wantsBackyard = labels.some(
    (label) => typeof label === "string" && label.startsWith(LABEL_PREFIX),
  );
  if (!wantsBackyard) return null;

  // A job may only use the runner minted for its own run, never another run's.
  const runId = integer(job.run_id, "workflow_job.run_id");
  const runnerLabel = runnerLabelFor(runId);
  if (!labels.includes(runnerLabel)) return null;

  const repository = record(payload.repository, "repository");
  const installation = record(payload.installation, "installation");

  return {
    action: payload.action,
    jobId: integer(job.id, "workflow_job.id"),
    runId,
    runAttempt:
      job.run_attempt === undefined ? 1 : integer(job.run_attempt, "workflow_job.run_attempt"),
    runnerLabel,
    ...(typeof job.conclusion === "string" ? { conclusion: job.conclusion } : {}),
    repository: {
      id: integer(repository.id, "repository.id"),
      fullName: text(repository.full_name, "repository.full_name"),
    },
    installationId: integer(installation.id, "installation.id"),
  };
}

const isHandledAction = (action: unknown): action is WorkflowJobAction =>
  HANDLED_ACTIONS.includes(action as WorkflowJobAction);

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const malformed = (field: string) =>
  new MalformedPayloadError(`malformed workflow_job payload: invalid ${field}`);

function record(value: unknown, field: string): Record<string, unknown> {
  if (!isRecord(value)) throw malformed(field);
  return value;
}

function integer(value: unknown, field: string): number {
  if (!Number.isSafeInteger(value)) throw malformed(field);
  return value as number;
}

function text(value: unknown, field: string): string {
  if (typeof value !== "string" || value === "") throw malformed(field);
  return value;
}

/**
 * Returns the installation ID of an `installation` `deleted` delivery (the App was uninstalled),
 * or `null` for any other event.
 */
export function parseUninstall(eventName: string | null, payload: unknown): number | null {
  if (eventName !== "installation" || !isRecord(payload) || payload.action !== "deleted") {
    return null;
  }
  return integer(record(payload.installation, "installation").id, "installation.id");
}
