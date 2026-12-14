import type { JobList } from "@backyard/core";
import { useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { useEffect } from "react";
import type { BackyardApi } from "../../../shared/api.ts";
import { formatClockTime, formatDuration, useNow } from "../now.ts";
import { CancelRun } from "./cancel-run.tsx";
import { jobsQuery } from "./jobs-query.ts";
import { LiveLog } from "./live-log.tsx";
import { Steps } from "./steps.tsx";
import "../styles/job-detail.css";

type RunningJob = JobList["running"][number];
type GitHubJob = NonNullable<RunningJob["job"]>;

interface JobDetailProps {
	api: BackyardApi;
	/** The job container's name. */
	container: string;
}

/** A job's detail: what the job is, its steps and its live log. */
export function JobDetail({ api, container }: JobDetailProps) {
	const { data: jobs } = useQuery(jobsQuery(api));
	const running = jobs?.running.find((each) => each.container === container);
	const now = useNow();
	const title = running ? jobTitle(running) : container;
	useEffect(() => {
		document.title = `backyard — ${title}`;
	}, [title]);
	return (
		<>
			<header className="detail-header">
				<p className="muted">
					<Link to="/">jobs</Link> / {container}
				</p>
				<div className="detail-title">
					<div>
						<h1>{title}</h1>
						{running && <Facts running={running} />}
					</div>
					{running && <State running={running} now={now} />}
				</div>
				{running?.job && <Actions api={api} job={running.job} />}
			</header>
			<div className="detail-body">
				<Steps steps={running?.steps ?? []} now={now} />
				<LiveLog api={api} container={container} />
			</div>
		</>
	);
}

/** `me/app · CI › test`, or only the repo while the runner waits for its job. */
function jobTitle({ repo, job }: RunningJob): string {
	return job ? `${repo} · ${job.workflowName ?? "—"} › ${job.name}` : repo;
}

/** Where the job runs and since when. */
function Facts({ running }: { running: RunningJob }) {
	return (
		<p className="detail-facts muted">
			{running.job?.headBranch && (
				<span>
					branch <span className="strong">{running.job.headBranch}</span>
				</span>
			)}
			<span>
				container <span className="strong">{running.container}</span>
			</span>
			<span>
				started <span className="strong">{formatClockTime(running.since)}</span>
			</span>
		</p>
	);
}

/** What I can do with the job: see it on GitHub, or cancel its run. */
function Actions({ api, job }: { api: BackyardApi; job: GitHubJob }) {
	return (
		<div className="detail-actions">
			<a
				className="detail-button"
				href={`${job.runUrl}/job/${job.id}`}
				target="_blank"
				rel="noreferrer"
			>
				open on github ↗
			</a>
			<CancelRun
				api={api}
				repo={job.repo}
				runId={job.runId}
				workflowName={job.workflowName}
			/>
		</div>
	);
}

/** `▶ running 02:41`: what the container does, and for how long. */
function State({ running, now }: { running: RunningJob; now: number }) {
	const elapsed = formatDuration(now - running.since.getTime());
	return running.job ? (
		<p role="status" className="tone-running">
			▶ running {elapsed}
		</p>
	) : (
		<p role="status" className="tone-waiting">
			◷ starting {elapsed}
		</p>
	);
}
