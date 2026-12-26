import type { GithubLogApi } from "../../src/api";
import { GITHUB_JOBS } from "../data/jobs";
import { nothing } from "./nothing";

export const githubLogApi: GithubLogApi = {
    githubRunJobs: async () => ({ jobs: GITHUB_JOBS, total: GITHUB_JOBS.length }),
    // The logs of these jobs are with the others already.
    openGithubLog: nothing,
};
