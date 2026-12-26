import type { GithubJob, GithubJobs } from "../../api";
import { conclusionResult, type JobResult, NOTHING, timeBetween } from "./job-history-texts";

const COMPLETED = "completed";
const IN_PROGRESS = "in_progress";
const SKIPPED = "skipped";

export const githubJobName = ({ name, jobId }: GithubJob): string => name ?? `Job ${jobId}`;

const isOver = ({ status, conclusion }: GithubJob): boolean =>
    status === COMPLETED || conclusion !== null;

/** GitHub hands out the log of a job once it is over. One that was skipped has none. */
export const mayHaveLog = (job: GithubJob): boolean => isOver(job) && job.conclusion !== SKIPPED;

export function githubJobResult(job: GithubJob): JobResult {
    if (job.conclusion === SKIPPED) return { group: "github", label: "Skipped" };
    if (job.conclusion !== null) return conclusionResult(job.conclusion);
    if (isOver(job)) return { group: "other", label: "Unknown" };
    return job.status === IN_PROGRESS
        ? { group: "running", label: "Running" }
        : { group: "github", label: "Waiting" };
}

/** How long the job ran, once it is over. */
export function githubJobTime(job: GithubJob): string {
    const { startedAt, completedAt } = job;
    const hasRun = mayHaveLog(job) && startedAt !== null && completedAt !== null;
    return hasRun ? timeBetween(startedAt, completedAt) : NOTHING;
}

/** What the list of the jobs leaves open. */
export function jobsNote({ jobs, total }: GithubJobs): string {
    if (jobs.length === 0) return "GitHub lists no jobs for this run yet.";
    if (total > jobs.length) {
        return `These are ${jobs.length} of ${total} jobs. The others are on GitHub.`;
    }
    return jobs.every(isOver) ? "" : "The log of a job can be opened once the job is over.";
}
