import type { WorkflowRun } from "../github/app-client";
import type { ActionsTokenClaims } from "../github/oidc";

export const FALLBACK_RUNNER = "ubuntu-latest";

export type RefusalReason =
  | "not_linked"
  | "run_mismatch"
  | "actor_not_owner"
  | "triggering_actor_not_owner"
  | "fork_pull_request"
  | "device_offline"
  /** Found out when the run is approved, see `DeviceSession.approveRun`. */
  | "device_paused";

export type Decision =
  | { approved: true; runner: string }
  | { approved: false; runner: typeof FALLBACK_RUNNER; reason: RefusalReason };

export interface PickInput {
  token: ActionsTokenClaims;
  run: WorkflowRun;
  /** Owner of the linked installation, or undefined if it isn't linked. */
  ownerId: number | undefined;
  deviceOnline: boolean;
}

const PULL_REQUEST_EVENTS = new Set(["pull_request", "pull_request_target"]);

/** Decides where a run executes. Only the linked owner's own, non-fork runs go to their device. */
export function decide({ token, run, ownerId, deviceOnline }: PickInput): Decision {
  const reason = refusal({ token, run, ownerId, deviceOnline });
  return reason
    ? { approved: false, runner: FALLBACK_RUNNER, reason }
    : { approved: true, runner: `backyard-${run.id}` };
}

function refusal({ token, run, ownerId, deviceOnline }: PickInput): RefusalReason | undefined {
  if (ownerId === undefined) return "not_linked";
  if (run.id !== token.runId || run.repositoryId !== token.repositoryId) return "run_mismatch";
  if (run.actorId !== ownerId) return "actor_not_owner";
  if (run.triggeringActorId !== ownerId) return "triggering_actor_not_owner";
  if (PULL_REQUEST_EVENTS.has(run.event) && run.headRepositoryId !== run.repositoryId) {
    return "fork_pull_request";
  }
  if (!deviceOnline) return "device_offline";
  return undefined;
}
