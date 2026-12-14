import { type QueryClient, queryOptions } from "@tanstack/react-query";
import type { BackyardApi } from "../../shared/api.ts";
import { callCore } from "./core-call.ts";

/**
 * How often the window asks core's status again on its own. Core sends no
 * event when it has started, or when the CLI adds a repo or changes a
 * setting, so the window would not see those otherwise.
 */
const STATUS_REFRESH_MS = 5000;

/** Core's status, as `status` answers it. */
export function statusQuery(api: BackyardApi) {
	return queryOptions({
		queryKey: ["status"],
		queryFn: () => callCore(api, { type: "status" }),
		refetchInterval: STATUS_REFRESH_MS,
		// A call that failed is not worth repeating at once: the window and core
		// run in one app, so it fails the same way again.
		retry: false,
	});
}

/**
 * Asks core again for everything the window shows on each event of core,
 * such as a gate going online or a job ending. Answers a function that
 * stops it.
 */
export function refreshOnEvents(
	api: BackyardApi,
	queryClient: QueryClient,
): () => void {
	return api.onEvent(() => void queryClient.invalidateQueries());
}
