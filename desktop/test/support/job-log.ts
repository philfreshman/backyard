import { vi } from "vitest";
import type {
    FailureSummary,
    GithubJob,
    GithubJobs,
    GithubLogApi,
    JobLog,
    JobLogApi,
    LogLine,
    LogPlace,
    LogStep,
} from "../../src/api";

const MAX_LINES_AT_ONCE = 2000;

interface FakeStep extends LogStep {
    lines: string[];
    newest: string[];
    /** The number of the first line that is still there. */
    oldest: number;
}

const toLines = (lines: string[]): LogLine[] => lines.map((text) => ({ at: null, text }));

/** A job that failed on GitHub yesterday. */
export function githubJob(jobId: number, change: Partial<GithubJob> = {}): GithubJob {
    const startedAt = Date.parse("2026-12-23T22:42:00");
    return {
        jobId,
        name: `job ${jobId}`,
        status: "completed",
        conclusion: "failure",
        startedAt,
        completedAt: startedAt + 65_000,
        ...change,
    };
}

/** The part of the app shell that keeps the logs of jobs; it answers as desktop/core/src/job_log/store.rs. */
export class FakeJobLogs {
    jobIds: number[] = [];
    state: JobLog["state"] = "following";
    isIncomplete = false;
    steps: FakeStep[] = [];
    current: number | null = null;
    firstError: LogPlace | null = null;
    failure: FailureSummary | null = null;
    onGithub: GithubJobs = { jobs: [], total: 0 };

    /** A step begins, and becomes the current one. */
    start(name: string | null, lines: string[] = []): FakeStep {
        const step: FakeStep = {
            name,
            state: "running",
            startedAt: Date.now(),
            endedAt: null,
            hasLines: false,
            lines,
            newest: [],
            oldest: 0,
        };
        this.steps.push(step);
        this.current = this.steps.length - 1;
        return step;
    }

    readonly api = {
        jobLogs: vi.fn<JobLogApi["jobLogs"]>(async () => this.jobIds),
        jobLog: vi.fn<JobLogApi["jobLog"]>(async (_jobId, { step, from }) => {
            const index = step ?? this.current;
            const steps = this.steps.map(({ name, state, startedAt, endedAt, hasLines }) => ({
                name,
                state,
                startedAt,
                endedAt,
                hasLines,
            }));
            const chosen = index === null ? undefined : this.steps[index];
            const { state, isIncomplete, current } = this;
            const view = { state, isIncomplete, steps, current };
            if (index === null || !chosen) return { ...view, shown: null };
            const { lines, newest, oldest } = chosen;
            const end = oldest + lines.length;
            const first = Math.min(end, Math.max(from ?? 0, oldest, end - MAX_LINES_AT_ONCE));
            const missing = toLines(lines.slice(first - oldest));
            const shown = { step: index, first, oldest, lines: missing, newest: toLines(newest) };
            return { ...view, shown };
        }),
        earlierLogLines: vi.fn<JobLogApi["earlierLogLines"]>(async (_jobId, step, before) => {
            const { lines = [], oldest = 0 } = this.steps[step] ?? {};
            const first = Math.max(oldest, before - MAX_LINES_AT_ONCE);
            return { first, oldest, lines: toLines(lines.slice(first - oldest, before - oldest)) };
        }),
        logLinesFrom: vi.fn<JobLogApi["logLinesFrom"]>(async (_jobId, step, from) => {
            const { lines = [], oldest = 0 } = this.steps[step] ?? {};
            const first = Math.max(oldest, from);
            const part = lines.slice(first - oldest, first - oldest + MAX_LINES_AT_ONCE);
            return { first, oldest, end: oldest + lines.length, lines: toLines(part) };
        }),
        searchLog: vi.fn<JobLogApi["searchLog"]>(async (_jobId, text) =>
            this.steps
                .map(({ lines, newest, oldest }, step) => ({
                    step,
                    lines: [...lines, ...newest].flatMap((line, index) =>
                        line.toLowerCase().includes(text.toLowerCase()) ? [oldest + index] : [],
                    ),
                }))
                .filter((hits) => hits.lines.length > 0),
        ),
        firstLogError: vi.fn<JobLogApi["firstLogError"]>(async () => this.firstError),
        failureSummary: vi.fn<JobLogApi["failureSummary"]>(async () => this.failure),
        githubRunJobs: vi.fn<GithubLogApi["githubRunJobs"]>(async () => this.onGithub),
        openGithubLog: vi.fn<GithubLogApi["openGithubLog"]>(async () => {}),
        copyFailureSummary: vi.fn<JobLogApi["copyFailureSummary"]>(async () => {}),
        copyLogStep: vi.fn<JobLogApi["copyLogStep"]>(async () => {}),
        exportLog: vi.fn<JobLogApi["exportLog"]>(async () => "backyard-log-9001.txt"),
    };
}
