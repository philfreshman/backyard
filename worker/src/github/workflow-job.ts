/** `workflow_job` actions backyard-ci reacts to. */
const HANDLED_ACTIONS = ["queued", "in_progress", "completed"] as const;

export type WorkflowJobAction = (typeof HANDLED_ACTIONS)[number];

/** The few fields of a `workflow_job` delivery the worker needs. Nothing else is kept. */
export interface WorkflowJobEvent {
  action: WorkflowJobAction;
  jobId: number;
  runId: number;
  runnerLabel: string;
  repository: { id: number; fullName: string };
  installationId: number;
}

/** A canonical `backyard-<run_id>` label, as created by the `pick` endpoint. */
const RUNNER_LABEL = /^backyard-(0|[1-9][0-9]*)$/;

export class MalformedPayloadError extends Error {}

/**
 * Extracts a backyard job event from a webhook delivery.
 * Returns `null` for anything backyard-ci ignores: other events, other actions and jobs without
 * a `backyard-<run_id>` label.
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

  const runnerLabel = labels.find(
    (label): label is string => typeof label === "string" && RUNNER_LABEL.test(label),
  );
  if (!runnerLabel) return null;

  const repository = record(payload.repository, "repository");
  const installation = record(payload.installation, "installation");

  return {
    action: payload.action,
    jobId: integer(job.id, "workflow_job.id"),
    runId: integer(job.run_id, "workflow_job.run_id"),
    runnerLabel,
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
