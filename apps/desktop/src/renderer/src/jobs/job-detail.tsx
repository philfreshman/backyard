import type { JobList } from "@backyard/core";
import { useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { useEffect, useState } from "react";
import type { BackyardApi } from "../../../shared/api.ts";
import { formatClockTime, formatDuration, useNow } from "../now.ts";
import { CancelRun } from "./cancel-run.tsx";
import { historyQuery, jobsQuery } from "./jobs-query.ts";
import { LiveLog } from "./live-log.tsx";
import { type Finished, resultLooks } from "./results.ts";
import { Steps } from "./steps.tsx";
import "../styles/job-detail.css";

type RunningJob = JobList["running"][number];
type GitHubJob = NonNullable<RunningJob["job"]>;

interface JobDetailProps {
	api: BackyardApi;
	/** The job container's name. */
	container: string;
}

/**
 * How many of the newest finished jobs the detail looks through for its
 * job's result, once the job is done.
 */
const RESULT_SEARCH_DEPTH = 50;

/**
 * A job's detail: what the job is, its steps and its live log. Once the job
 * is done, it keeps what it last saw of it and shows how it ended. Opened
 * after the job ended, it shows the job as the history holds it.
 */
export function JobDetail({ api, container }: JobDetailProps) {
	const { data: jobs } = useQuery(jobsQuery(api));
	const now = useNow();
	const runningNow = jobs?.running.find((each) => each.container === container);
	const running = useLastSeen(runningNow);
	const ended = jobs !== undefined && runningNow === undefined;
	const result = useResult(api, container, ended, running?.job?.id);
	const title = jobTitle(running, result) ?? container;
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
						<Facts container={container} running={running} result={result} />
					</div>
					{running && !ended && <State running={running} now={now} />}
					{ended && <Ended result={result} />}
				</div>
				<Actions
					api={api}
					job={running?.job}
					result={result}
					cancellable={!ended}
				/>
			</header>
			<div className="detail-body">
				<Steps steps={running?.steps ?? []} now={now} />
				<LiveLog api={api} container={container} />
			</div>
		</>
	);
}

/** `value` while it is there, and the last value it had once it is gone. */
function useLastSeen<T>(value: T | undefined): T | undefined {
	const [lastSeen, setLastSeen] = useState(value);
	if (value !== undefined && value !== lastSeen) setLastSeen(value);
	return value ?? lastSeen;
}

/**
 * How the job of `container` ended, once it has and the history holds it:
 * the entry of GitHub's job `jobId`, when the detail saw it, or else the
 * entry whose log is the container's.
 */
function useResult(
	api: BackyardApi,
	container: string,
	ended: boolean,
	jobId: number | undefined,
) {
	const { data: history } = useQuery({
		...historyQuery(api, RESULT_SEARCH_DEPTH),
		enabled: ended,
	});
	return history?.entries.find(
		(entry) =>
			entry.jobId === jobId || entry.logPath?.endsWith(`/${container}.log`),
	);
}

/** `✕ failed 01:12`: how the job ended and how long it ran. */
function Ended({ result }: { result: Finished | undefined }) {
	if (!result) {
		return (
			<p role="status" className="muted">
				· done
			</p>
		);
	}
	const { glyph, tone } = resultLooks[result.result];
	return (
		<p role="status" className={tone}>
			{glyph} {result.result} {formatDuration(result.durationMs)}
		</p>
	);
}

/**
 * `me/app · CI › test`, or only the repo while the runner waits for its
 * job; nothing when the detail knows neither.
 */
function jobTitle(
	running: RunningJob | undefined,
	result: Finished | undefined,
): string | undefined {
	if (running?.job) {
		const { workflowName, name } = running.job;
		return `${running.repo} · ${workflowName ?? "—"} › ${name}`;
	}
	if (result) return `${result.repo} · ${result.workflow} › ${result.job}`;
	return running?.repo;
}

interface FactsProps {
	container: string;
	running: RunningJob | undefined;
	result: Finished | undefined;
}

/** The job's branch, its container and since when it runs, as far as the detail knows them. */
function Facts({ container, running, result }: FactsProps) {
	const branch = running?.job?.headBranch ?? result?.branch;
	return (
		<p className="detail-facts muted">
			{branch && (
				<span>
					branch <span className="strong">{branch}</span>
				</span>
			)}
			<span>
				container <span className="strong">{container}</span>
			</span>
			{running && (
				<span>
					started{" "}
					<span className="strong">{formatClockTime(running.since)}</span>
				</span>
			)}
		</p>
	);
}

interface ActionsProps {
	api: BackyardApi;
	/** The job as core's job list showed it, once its runner took it. */
	job: GitHubJob | undefined;
	/** The job as the history holds it, once it ended. */
	result: Finished | undefined;
	/** Whether its run can still be cancelled: not once the job is done. */
	cancellable: boolean;
}

/** What I can do with the job: see it on GitHub, or cancel its run. */
function Actions({ api, job, result, cancellable }: ActionsProps) {
	const page = job
		? `${job.runUrl}/job/${job.id}`
		: result && `${result.runUrl}/job/${result.jobId}`;
	if (!page) return null;
	return (
		<div className="detail-actions">
			<a className="detail-button" href={page} target="_blank" rel="noreferrer">
				open on github ↗
			</a>
			{job && cancellable && (
				<CancelRun
					api={api}
					repo={job.repo}
					runId={job.runId}
					workflowName={job.workflowName}
				/>
			)}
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
