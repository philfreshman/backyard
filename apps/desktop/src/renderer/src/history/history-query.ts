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
 * window holds only the pages it asked for. Each page starts after the last
 * job of the page before, so a job that finishes in between puts no job on
 * two pages.
 */
export function historyPagesQuery(api: BackyardApi, filters: HistoryFilters) {
	return infiniteQueryOptions({
		queryKey: ["history", "pages", filters],
		queryFn: ({ pageParam: after }) =>
			callCore<HistoryRequest>(api, {
				type: "list-history",
				...filters,
				limit: PAGE_SIZE,
				offset: 0,
				after,
			}),
		initialPageParam: undefined as HistoryRequest["after"],
		getNextPageParam: (last, pages) => {
			const shown = pages.reduce(
				(count, page) => count + page.entries.length,
				0,
			);
			const lastShown = last.entries.at(-1);
			if (lastShown === undefined || shown >= last.total) return undefined;
			return { finishedAt: lastShown.finishedAt, id: lastShown.id };
		},
		retry: false,
	});
}
