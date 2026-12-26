import type { JobHistoryApi } from "../../src/api";
import { GITHUB_RUNS, JOBS } from "../data/jobs";
import { nothing } from "./nothing";

const KEPT_DAYS = 90;

export const jobHistoryApi: JobHistoryApi = {
    jobHistory: async () => ({
        jobs: JOBS,
        githubRuns: GITHUB_RUNS,
        keptDays: KEPT_DAYS,
        wasUnreadable: false,
    }),
    onJobHistoryChanged: nothing,
};
