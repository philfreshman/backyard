import { keepPreviousData, useInfiniteQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { useState } from "react";
import type { BackyardApi } from "../../../shared/api.ts";
import { formatDuration } from "../../../shared/duration.ts";
import { type Finished, githubReasons, resultLooks } from "../jobs/results.ts";
import { formatDayTime } from "../now.ts";
import { Filter } from "./filter.tsx";
import { type HistoryFilters, historyPagesQuery } from "./history-query.ts";
import "../styles/jobs.css";
import "../styles/history.css";

const RESULTS = ["passed", "failed", "cancelled"] as const;
const PLACES = ["mac", "github"] as const;

/** The History screen: the finished jobs, newest first, filtered as I pick. */
export function HistoryScreen({ api }: { api: BackyardApi }) {
	const [filters, setFilters] = useState<HistoryFilters>({});
	const { data, hasNextPage, fetchNextPage, isFetchingNextPage } =
		useInfiniteQuery({
			...historyPagesQuery(api, filters),
			// The jobs shown so far stay until those of new filters are in.
			placeholderData: keepPreviousData,
		});
	const pages = data?.pages ?? [];
	const entries = pages.flatMap((page) => page.entries);
	const newest = pages[0];
	return (
		<>
			<div className="filters">
				<Filter
					label="repo"
					options={newest?.repos ?? []}
					value={filters.repo ?? null}
					onChange={(repo) =>
						setFilters({ ...filters, repo: repo ?? undefined })
					}
				/>
				<Filter
					label="result"
					options={RESULTS}
					value={filters.result ?? null}
					onChange={(result) =>
						setFilters({ ...filters, result: result ?? undefined })
					}
				/>
				<Filter
					label="ran on"
					options={PLACES}
					value={filters.place ?? null}
					onChange={(place) =>
						setFilters({ ...filters, place: place ?? undefined })
					}
				/>
			</div>
			<HistoryTable entries={entries} />
			<footer className="history-footer muted">
				<span>
					{entries.length} of {newest?.total ?? 0} jobs
				</span>
				{hasNextPage && (
					<button
						type="button"
						className="link-button"
						disabled={isFetchingNextPage}
						onClick={() => void fetchNextPage()}
					>
						load more ↓
					</button>
				)}
			</footer>
		</>
	);
}

/** The finished jobs, one row each. */
function HistoryTable({ entries }: { entries: Finished[] }) {
	return (
		<div className="table-frame history-table">
			<table aria-label="history">
				<thead>
					<tr>
						<th>TIME</th>
						<th>RESULT</th>
						<th>REPO</th>
						<th>WORKFLOW › JOB</th>
						<th>BRANCH</th>
						<th>RAN ON</th>
						<th>WAITED</th>
						<th>DURATION</th>
						<th />
					</tr>
				</thead>
				<tbody>
					{entries.map((entry) => (
						<HistoryRow key={entry.id} entry={entry} />
					))}
				</tbody>
			</table>
		</div>
	);
}

/** A finished job: when it ended, how, where it ran and for how long. */
function HistoryRow({ entry }: { entry: Finished }) {
	const { glyph, tone } = resultLooks[entry.result];
	return (
		<tr>
			<td className="muted">{formatDayTime(entry.finishedAt)}</td>
			<td className={tone}>
				{glyph} {entry.result}
			</td>
			<td className="strong">{entry.repo}</td>
			<td>
				{entry.workflow} › {entry.job}
			</td>
			<td className="muted">{entry.branch}</td>
			<RanOn entry={entry} />
			<td>{formatDuration(entry.waitedMs)}</td>
			<td>{formatDuration(entry.durationMs)}</td>
			<td>
				<LogLink entry={entry} />{" "}
				<a
					href={`${entry.runUrl}/job/${entry.jobId}`}
					target="_blank"
					rel="noreferrer"
				>
					github ↗
				</a>
			</td>
		</tr>
	);
}

/** `mac`, or `github · fork PR`: where the job ran, and why on GitHub. */
function RanOn({ entry }: { entry: Finished }) {
	if (entry.place === "mac") return <td>mac</td>;
	const reason =
		entry.githubReason && ` · ${githubReasons[entry.githubReason]}`;
	return <td className="tone-github">github{reason}</td>;
}

/** A link to the job's detail with its log, while the history keeps its log file. */
function LogLink({ entry }: { entry: Finished }) {
	const container = entry.logPath?.match(/([^/]+)\.log$/)?.[1];
	if (!container) return null;
	return (
		<Link to="/jobs/$container" params={{ container }}>
			logs →
		</Link>
	);
}
