import { queryOptions } from "@tanstack/react-query";
import type { BackyardApi } from "../../../shared/api.ts";
import { callCore } from "../core-call.ts";

/**
 * How often the window asks for the jobs again on its own: as often as core
 * polls GitHub by default, which is when a job's steps change. Core sends
 * no event for a new step.
 */
const JOBS_REFRESH_MS = 2000;

/** The running and waiting jobs, as `list-jobs` answers them. */
export function jobsQuery(api: BackyardApi) {
	return queryOptions({
		queryKey: ["jobs"],
		queryFn: () => callCore(api, { type: "list-jobs" }),
		refetchInterval: JOBS_REFRESH_MS,
		retry: false,
	});
}

/** The newest finished jobs, at most `limit`, as `list-history` answers them. */
export function historyQuery(api: BackyardApi, limit: number) {
	return queryOptions({
		queryKey: ["history", limit],
		queryFn: () => callCore(api, { type: "list-history", limit, offset: 0 }),
		retry: false,
	});
}
