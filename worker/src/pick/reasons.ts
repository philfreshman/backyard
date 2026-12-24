/**
 * Every reason `pick` can answer with when a run goes to GitHub (docs/pick.md). The app has a
 * sentence for each, and its tests compare against this list. Keep this file free of imports, so
 * that they can read it.
 */
export const PICK_REASONS = [
  "missing_token",
  "invalid_token",
  "invalid_request",
  "error",
  "not_linked",
  "run_mismatch",
  "actor_not_owner",
  "triggering_actor_not_owner",
  "fork_pull_request",
  "device_offline",
  "device_paused",
] as const;

export type PickReason = (typeof PICK_REASONS)[number];

/** Whether the run is someone else's, so that the device learns no more than that it was there. */
export const isSomeoneElses = (reason: string): boolean =>
  reason === "actor_not_owner" || reason === "triggering_actor_not_owner";
