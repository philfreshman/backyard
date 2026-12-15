import type { CallRequest } from "@backyard/core";
import { infiniteQueryOptions } from "@tanstack/react-query";
import type { BackyardApi } from "../../../shared/api.ts";
import { callCore } from "../core-call.ts";

type HistoryRequest = Extract<CallRequest, { type: "list-history" }>;

/** Which finished jobs the History screen shows; a filter not given matches every job. */
export type HistoryFilters = Pick<HistoryRequest, "repo" | "result" | "place">;

/** How many finished jobs the History screen asks core for at a time. */
const PAGE_SIZE = 50;

/**
 * The finished jobs that match `filters`, newest first, a page of
 * `list-history` at a time: core filters and pages them in SQLite, so the
 * window holds only the pages it asked for.
 */
export function historyPagesQuery(api: BackyardApi, filters: HistoryFilters) {
	return infiniteQueryOptions({
		queryKey: ["history", "pages", filters],
		queryFn: ({ pageParam: offset }) =>
			callCore(api, {
				type: "list-history",
				...filters,
				limit: PAGE_SIZE,
				offset,
			}),
		initialPageParam: 0,
		// The next page starts after the jobs shown so far, until all are.
		getNextPageParam: (last, pages) => {
			const shown = pages.reduce(
				(count, page) => count + page.entries.length,
				0,
			);
			return shown < last.total ? shown : undefined;
		},
		retry: false,
	});
}
