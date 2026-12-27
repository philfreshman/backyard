import type { GithubJob, GithubRun, HistoryJob } from "../../src/api";
import { ALSO_READY, READY } from "./repositories";
import { ago, DAY, HOUR, MINUTE, SECOND } from "./times";

export const RUNNING_JOB = 9004;
export const FAILED_JOB = 9003;
export const CANCELLED_JOB = 9002;
export const PASSED_JOB = 9001;

export const FAILED_ON_GITHUB = 9101;
export const PASSED_ON_GITHUB = 9102;

const passed: HistoryJob = {
    runId: 701,
    jobId: PASSED_JOB,
    runAttempt: 1,
    repository: ALSO_READY,
    workflow: "CI",
    name: "test",
    branch: "main",
    commit: "3f1c9a7be2d04856",
    arrivedAt: ago(DAY),
    startedAt: ago(DAY),
    endedAt: ago(DAY - 48 * SECOND),
    state: { name: "finished", conclusion: "success" },
    interrupted: false,
    movedBecause: null,
    image: "ghcr.io/catthehacker/ubuntu:act-24.04",
};

const cancelled: HistoryJob = {
    ...passed,
    runId: 702,
    jobId: CANCELLED_JOB,
    repository: READY,
    name: "lint",
    branch: "feat/search",
    commit: "b84e02d16c7fa935",
    arrivedAt: ago(3 * HOUR),
    startedAt: ago(3 * HOUR),
    endedAt: ago(3 * HOUR - 21 * SECOND),
    state: { name: "finished", conclusion: "cancelled" },
};

const failed: HistoryJob = {
    ...cancelled,
    runId: 703,
    jobId: FAILED_JOB,
    runAttempt: 2,
    name: "test (node 24)",
    arrivedAt: ago(25 * MINUTE),
    startedAt: ago(25 * MINUTE),
    endedAt: ago(25 * MINUTE - 73 * SECOND),
    state: { name: "finished", conclusion: "failure" },
};

const running: HistoryJob = {
    ...cancelled,
    runId: 704,
    jobId: RUNNING_JOB,
    name: "test",
    commit: "57d0ce9b41a8f263",
    arrivedAt: ago(2 * MINUTE),
    startedAt: ago(2 * MINUTE),
    endedAt: null,
    state: { name: "running" },
};

/** Newest first, as the app sends them. */
export const JOBS: HistoryJob[] = [running, failed, cancelled, passed];

export const GITHUB_RUNS: GithubRun[] = [
    {
        runId: 705,
        runAttempt: 1,
        repository: READY,
        workflowFile: "ci.yml",
        reason: "device_offline",
        refusedAt: ago(5 * HOUR),
    },
];

const failedOnGithub: GithubJob = {
    jobId: FAILED_ON_GITHUB,
    name: "test (node 24)",
    status: "completed",
    conclusion: "failure",
    startedAt: ago(5 * HOUR),
    completedAt: ago(5 * HOUR - 73 * SECOND),
};

/** The jobs of the run above. */
export const GITHUB_JOBS: GithubJob[] = [
    failedOnGithub,
    {
        ...failedOnGithub,
        jobId: PASSED_ON_GITHUB,
        name: "lint",
        conclusion: "success",
        completedAt: ago(5 * HOUR - 48 * SECOND),
    },
    {
        ...failedOnGithub,
        jobId: 9103,
        name: "browser tests",
        status: "in_progress",
        conclusion: null,
        completedAt: null,
    },
    { ...failedOnGithub, jobId: 9104, name: "deploy", conclusion: "skipped" },
];
