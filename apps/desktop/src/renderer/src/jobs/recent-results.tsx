import { useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import type { BackyardApi } from "../../../shared/api.ts";
import { formatDuration } from "../../../shared/duration.ts";
import { SectionHeading } from "../section-heading.tsx";
import { historyQuery } from "./jobs-query.ts";
import { type Finished, githubReasons, resultLooks } from "./results.ts";

/** How many finished jobs the Jobs screen shows. */
const RECENT_JOBS = 5;

/** The newest finished jobs, with a link to the whole history. */
export function RecentResults({ api }: { api: BackyardApi }) {
	const { data: history } = useQuery(historyQuery(api, RECENT_JOBS));
	return (
		<section aria-labelledby="recent-heading">
			<SectionHeading id="recent-heading" title="recent" />
			<div className="list-frame">
				<ul>
					{history?.entries.map((entry) => (
						<li key={entry.id}>
							<span className={resultLooks[entry.result].tone}>
								{resultLooks[entry.result].glyph}
							</span>{" "}
							{entry.repo} · {entry.workflow} › {entry.job}{" "}
							<Place entry={entry} />
						</li>
					))}
				</ul>
				<Link to="/history">all history →</Link>
			</div>
		</section>
	);
}

/** Where a finished job ran: on the Mac with how long, or on GitHub and why. */
function Place({ entry }: { entry: Finished }) {
	if (entry.place === "mac") {
		return (
			<span className="muted">· mac · {formatDuration(entry.durationMs)}</span>
		);
	}
	const reason =
		entry.githubReason && ` (${githubReasons[entry.githubReason]})`;
	return <span className="tone-github">· github{reason}</span>;
}
