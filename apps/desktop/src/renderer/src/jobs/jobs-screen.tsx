import type { JobList } from "@backyard/core";
import { useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import type { BackyardApi } from "../../../shared/api.ts";
import { formatDuration } from "../../../shared/duration.ts";
import type { EventLog } from "../event-log.ts";
import { useNow } from "../now.ts";
import { SectionHeading } from "../section-heading.tsx";
import { Capacity } from "./capacity.tsx";
import { Events } from "./events.tsx";
import { jobsQuery } from "./jobs-query.ts";
import { RecentResults } from "./recent-results.tsx";
import "../styles/jobs.css";

type Job = JobList["waiting"][number];
type RunningJob = JobList["running"][number];

interface JobsScreenProps {
	api: BackyardApi;
	events: EventLog;
}

/**
 * The Jobs screen: the capacity at a glance, the jobs on the Mac and those
 * waiting for it, the recent results and core's events.
 */
export function JobsScreen({ api, events }: JobsScreenProps) {
	const { data: jobs } = useQuery(jobsQuery(api));
	const now = useNow();
	return (
		<>
			<Capacity api={api} />
			<RunningJobs jobs={jobs?.running ?? []} now={now} />
			<WaitingJobs jobs={jobs?.waiting ?? []} now={now} />
			<div className="jobs-columns">
				<RecentResults api={api} />
				<Events log={events} />
			</div>
		</>
	);
}

/** The job containers on the Mac, each with its job once it took one. */
function RunningJobs({ jobs, now }: { jobs: RunningJob[]; now: number }) {
	return (
		<section aria-labelledby="running-heading">
			<SectionHeading id="running-heading" title="running" />
			<div className="table-frame">
				<table>
					<thead>
						<tr>
							<th>STATUS</th>
							<th>REPO</th>
							<th>WORKFLOW › JOB</th>
							<th>BRANCH</th>
							<th>CURRENT STEP</th>
							<th>ELAPSED</th>
							<th />
						</tr>
					</thead>
					<tbody>
						{jobs.map((running) => (
							<tr key={running.container}>
								{running.job ? (
									<td className="tone-running">▶ running</td>
								) : (
									<td className="tone-waiting">◷ starting</td>
								)}
								<td className="strong">{running.repo}</td>
								<td>{running.job && workflowAndJob(running.job)}</td>
								<td className="muted">{running.job?.headBranch}</td>
								<td>{currentStep(running)?.name}</td>
								<td>{formatDuration(now - running.since.getTime())}</td>
								<td>
									<Link
										to="/jobs/$container"
										params={{ container: running.container }}
									>
										logs →
									</Link>
								</td>
							</tr>
						))}
					</tbody>
				</table>
			</div>
		</section>
	);
}

/** The jobs waiting in GitHub's queue for the Mac, in the order they will start. */
function WaitingJobs({ jobs, now }: { jobs: Job[]; now: number }) {
	return (
		<section aria-labelledby="waiting-heading">
			<SectionHeading id="waiting-heading" title="waiting" />
			<div className="table-frame">
				<table>
					<thead>
						<tr>
							<th>#</th>
							<th>REPO</th>
							<th>WORKFLOW › JOB</th>
							<th>BRANCH</th>
							<th>WAITING</th>
						</tr>
					</thead>
					<tbody>
						{jobs.map((job, index) => (
							<tr key={job.id}>
								<td className="tone-waiting">◷ {index + 1}</td>
								<td className="strong">{job.repo}</td>
								<td>{workflowAndJob(job)}</td>
								<td className="muted">{job.headBranch}</td>
								<td>{formatDuration(now - job.queuedAt.getTime())}</td>
							</tr>
						))}
					</tbody>
				</table>
			</div>
		</section>
	);
}

/** The step that runs now, or else the last one that started. */
function currentStep(running: RunningJob) {
	return (
		running.steps.find((step) => step.status === "in_progress") ??
		running.steps.findLast((step) => step.startedAt !== null)
	);
}

/** `CI › test`: the job's workflow and its name. */
function workflowAndJob(job: Job): string {
	return `${job.workflowName ?? "—"} › ${job.name}`;
}
