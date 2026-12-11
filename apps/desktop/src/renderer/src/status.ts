import { type QueryClient, queryOptions } from "@tanstack/react-query";
import type { BackyardApi } from "../../shared/api.ts";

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
		queryFn: async () => {
			const answer = await api.call({ type: "status" });
			if (!answer.ok) throw new Error(answer.error.message);
			return answer.result;
		},
		refetchInterval: STATUS_REFRESH_MS,
		// A call that failed is not worth repeating at once: the window and core
		// run in one app, so it fails the same way again.
		retry: false,
	});
}

/**
 * Asks core's status again on each event of core, such as a gate going
 * online. Answers a function that stops it.
 */
export function refreshOnEvents(
	api: BackyardApi,
	queryClient: QueryClient,
): () => void {
	const { queryKey } = statusQuery(api);
	return api.onEvent(() => void queryClient.invalidateQueries({ queryKey }));
}
