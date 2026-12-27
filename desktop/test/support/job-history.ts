import { vi } from "vitest";
import type { GithubRun, HistoryJob, JobHistory, JobHistoryApi } from "../../src/api";

export const MINUTE = 60_000;

/** A job that passed yesterday. */
export function pastJob(jobId: number, change: Partial<HistoryJob> = {}): HistoryJob {
    const arrivedAt = Date.parse("2026-12-23T10:00:00") + jobId;
    return {
        runId: 1,
        jobId,
        runAttempt: 1,
        repository: "octo/one",
        workflow: "CI",
        name: "test",
        branch: "main",
        commit: "0123456789abcdef",
        arrivedAt,
        startedAt: arrivedAt,
        endedAt: arrivedAt + 2 * MINUTE + 5_000,
        state: { name: "finished", conclusion: "success" },
        interrupted: false,
        movedBecause: null,
        image: "node:lts",
        ...change,
    };
}

/** A run that went to GitHub yesterday, because this machine was offline. */
export function githubRun(runId: number, change: Partial<GithubRun> = {}): GithubRun {
    return {
        runId,
        runAttempt: 1,
        repository: "octo/one",
        workflowFile: "ci.yml",
        reason: "device_offline",
        refusedAt: Date.parse("2026-12-23T22:41:00"),
        ...change,
    };
}

/** The part of the app shell that remembers jobs. */
export class FakeJobHistory {
    history: JobHistory = { jobs: [], githubRuns: [], keptDays: 90, wasUnreadable: false };
    private listener?: () => void;

    /** What the app shell reports when a job changes. */
    report(jobs: HistoryJob[]): void {
        this.history = { ...this.history, jobs };
        this.listener?.();
    }

    readonly api = {
        jobHistory: vi.fn<JobHistoryApi["jobHistory"]>(async () => structuredClone(this.history)),
        onJobHistoryChanged: vi.fn<JobHistoryApi["onJobHistoryChanged"]>(async (listener) => {
            this.listener = listener;
        }),
    };
}
