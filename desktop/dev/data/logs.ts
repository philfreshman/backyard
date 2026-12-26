import type { JobLog, LogStepState } from "../../src/api";
import {
    CANCELLED_JOB,
    FAILED_JOB,
    FAILED_ON_GITHUB,
    PASSED_JOB,
    PASSED_ON_GITHUB,
    RUNNING_JOB,
} from "./jobs";
import {
    CANCELLED,
    CHECKOUT,
    FAILING_TESTS,
    INSTALL,
    LINT,
    ODD_LINES,
    PASSING_TESTS,
    SET_UP,
} from "./log-texts";
import { ago, DAY, HOUR, MINUTE, SECOND } from "./times";

export interface MadeUpStep {
    name: string;
    state: LogStepState;
    startedAt: number | null;
    endedAt: number | null;
    lines: string[];
}

export interface MadeUpLog {
    state: JobLog["state"];
    steps: MadeUpStep[];
    /** The step that is worth looking at. */
    current: number;
}

type StepPlan = [name: string, state: LogStepState, seconds: number, lines: string[]];

const PREPARATION: StepPlan[] = [
    ["Set up job", "succeeded", 2, SET_UP],
    ["Run actions/checkout@v7", "succeeded", 3, CHECKOUT],
    ["Run npm ci", "succeeded", 9, INSTALL],
];

/** The steps follow each other from `begin` on. */
function madeUpLog(begin: number, current: number, plans: StepPlan[]): MadeUpLog {
    let time = begin;
    const steps = plans.map(([name, state, seconds, lines]): MadeUpStep => {
        const startedAt = state === "pending" || state === "skipped" ? null : time;
        time += seconds * SECOND;
        const endedAt = startedAt === null || state === "running" ? null : time;
        return { name, state, startedAt, endedAt, lines };
    });
    const isRunning = steps.some(({ state }) => state === "running");
    return { state: isRunning ? "following" : "ended", steps, current };
}

const passedLog = (begin: number) =>
    madeUpLog(begin, 3, [
        ...PREPARATION,
        ["Run npm test", "succeeded", 31, PASSING_TESTS],
        ["Print odd lines", "succeeded", 2, ODD_LINES],
        ["Complete job", "succeeded", 1, []],
    ]);

const failedLog = (begin: number) =>
    madeUpLog(begin, 3, [
        ...PREPARATION,
        ["Run npm test", "failed", 58, FAILING_TESTS],
        ["Upload coverage", "skipped", 0, []],
        ["Complete job", "succeeded", 1, []],
    ]);

const cancelledLog = (begin: number) =>
    madeUpLog(begin, 3, [...PREPARATION, ["Run npm run lint", "cancelled", 7, CANCELLED]]);

const runningLog = (begin: number) =>
    madeUpLog(begin, 3, [
        ...PREPARATION,
        ["Run npm run lint", "running", 0, LINT],
        ["Run npm test", "pending", 0, []],
    ]);

/** By the ID of the job, also for the jobs that ran on GitHub. */
export const LOGS: ReadonlyMap<number, MadeUpLog> = new Map([
    [RUNNING_JOB, runningLog(ago(2 * MINUTE))],
    [FAILED_JOB, failedLog(ago(25 * MINUTE))],
    [CANCELLED_JOB, cancelledLog(ago(3 * HOUR))],
    [PASSED_JOB, passedLog(ago(DAY))],
    [FAILED_ON_GITHUB, failedLog(ago(5 * HOUR))],
    [PASSED_ON_GITHUB, passedLog(ago(5 * HOUR))],
]);
