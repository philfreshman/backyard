import type { JobLog, LogStep, LogStepState } from "./api";
import { NOTHING, type ResultGroup, timeBetween } from "./job-history-texts";
import { withoutControls } from "./log-text";

export const STATE_LABELS: Record<LogStepState, string> = {
  pending: "Waiting",
  running: "Running",
  succeeded: "Passed",
  failed: "Failed",
  cancelled: "Cancelled",
  skipped: "Skipped",
  unknown: "Unknown",
};

/** Steps have the colors of the results in the list of jobs. */
export const STATE_GROUPS: Record<LogStepState, ResultGroup> = {
  pending: "github",
  running: "running",
  succeeded: "passed",
  failed: "failed",
  cancelled: "cancelled",
  skipped: "github",
  unknown: "other",
};

export const stepName = ({ name }: LogStep): string =>
  name === null ? "Step without a name" : withoutControls(name);

/** How long the step has been running, or ran. */
export function stepTime({ state, startedAt, endedAt }: LogStep, now: number): string {
  const end = endedAt ?? (state === "running" ? now : null);
  if (startedAt === null || end === null || state === "skipped") return NOTHING;
  return timeBetween(startedAt, end);
}

/** Why there are no lines to see, whatever step is chosen. */
export function logNote({ state }: JobLog): string {
  if (state === "waiting") return "The runner is starting. Its first step shows up here soon.";
  if (state === "unavailable") {
    return "Backyard can't read the log of this job. You can see it on GitHub.";
  }
  return "";
}

/** What to say in place of a step's lines. */
export function noLinesText({ state }: LogStep): string {
  if (state === "pending") return "This step hasn't started yet.";
  if (state === "skipped") return "This step was skipped.";
  if (state === "running") return "This step hasn't printed anything yet.";
  return "Backyard has no lines of this step.";
}

export function newLinesText(count: number): string {
  if (count <= 0) return "";
  return count === 1 ? "1 new line" : `${count} new lines`;
}
