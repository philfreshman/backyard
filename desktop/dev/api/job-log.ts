import type { FailureSummary, JobLogApi, LogLines } from "../../src/api";
import { readLine } from "../../src/features/runs/log-text";
import { JOBS } from "../data/jobs";
import { LOGS, type MadeUpLog } from "../data/logs";
import { nothing } from "./nothing";

const ERROR_MARK = "##[error]";
/** The app copies no more than this many lines either. */
const SUMMARY_LINES = 50;

function logOf(jobId: number): MadeUpLog {
    const log = LOGS.get(jobId);
    if (!log) throw new Error(`there is no made-up log of job ${jobId}`);
    return log;
}

const textsOf = (jobId: number, step: number): string[] => logOf(jobId).steps[step]?.lines ?? [];

const linesOf = (jobId: number, step: number, from: number, to?: number): LogLines => ({
    first: from,
    oldest: 0,
    lines: textsOf(jobId, step)
        .slice(from, to)
        .map((text) => ({ at: null, text })),
});

function summaryOf(jobId: number): FailureSummary | null {
    const { steps } = logOf(jobId);
    const step = steps.findIndex(({ state }) => state === "failed");
    const failed = steps[step];
    if (!failed) return null;
    const lines = failed.lines.slice(-SUMMARY_LINES).map(plainText).join("\n");
    return {
        step,
        text: `This GitHub Actions job failed.\n\nFailed step: ${failed.name}\n\nThe last ${SUMMARY_LINES} lines of this step:\n\n${lines}\n`,
    };
}

const plainText = (line: string): string =>
    readLine(line)
        .pieces.map(({ text }) => text)
        .join("");

export const jobLogApi: JobLogApi = {
    jobLogs: async () => JOBS.map(({ jobId }) => jobId),
    jobLog: async (jobId, wanted) => {
        const { state, steps, current } = logOf(jobId);
        const step = wanted.step ?? current;
        return {
            state,
            isIncomplete: false,
            steps: steps.map(({ lines, ...one }) => ({ ...one, hasLines: lines.length > 0 })),
            current,
            shown: { ...linesOf(jobId, step, wanted.from ?? 0), step, newest: [] },
        };
    },
    earlierLogLines: async (jobId, step, before) => linesOf(jobId, step, 0, before),
    logLinesFrom: async (jobId, step, from) => ({
        ...linesOf(jobId, step, from),
        end: textsOf(jobId, step).length,
    }),
    searchLog: async (jobId, text) =>
        logOf(jobId).steps.flatMap(({ lines }, step) => {
            const isHit = (line: string) =>
                plainText(line).toLowerCase().includes(text.toLowerCase());
            const hits = lines.flatMap((line, index) => (isHit(line) ? [index] : []));
            return hits.length > 0 ? [{ step, lines: hits }] : [];
        }),
    firstLogError: async (jobId) => {
        const places = logOf(jobId).steps.map(({ lines }, step) => ({
            step,
            line: lines.findIndex((line) => line.startsWith(ERROR_MARK)),
        }));
        return places.find(({ line }) => line >= 0) ?? null;
    },
    failureSummary: async (jobId) => summaryOf(jobId),
    copyFailureSummary: nothing,
    copyLogStep: nothing,
    exportLog: async (jobId) => `backyard-log-${jobId}.txt`,
};
