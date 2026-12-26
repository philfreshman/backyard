import { invoke } from "./invoke";

/** A run on GitHub, or one attempt of it. */
export interface GithubAttempt {
    /** `owner/name` */
    repository: string;
    runId: number;
    /** Null for the latest one, if nobody knows which. */
    attempt: number | null;
}

/** A job of a run, as GitHub describes it. Times are in ms. */
export interface GithubJob {
    jobId: number;
    name: string | null;
    /** GitHub's word, such as `in_progress` or `completed`. */
    status: string | null;
    /** GitHub's word, such as `success`. Null while the job isn't over. */
    conclusion: string | null;
    startedAt: number | null;
    completedAt: number | null;
}

export interface GithubJobs {
    jobs: GithubJob[];
    /** How many there are, also those that are missing in `jobs` because there are too many. */
    total: number;
}

/** The logs of runs that went to GitHub. */
export interface GithubLogApi {
    githubRunJobs(run: GithubAttempt): Promise<GithubJobs>;
    /** Downloads a log from GitHub. From then on, `JobLogApi` has it, until the next one is opened. */
    openGithubLog(repository: string, jobId: number): Promise<void>;
}

export const githubLogApi: GithubLogApi = {
    githubRunJobs: (run) => invoke("github_run_jobs", { run }),
    openGithubLog: (repository, jobId) => invoke("open_github_log", { repository, jobId }),
};
