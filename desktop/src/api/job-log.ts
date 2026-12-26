import { invoke } from "./invoke";

/** How a step of a job is going; the states of desktop/core/src/job_log/mod.rs. */
export type LogStepState =
    | "pending"
    | "running"
    | "succeeded"
    | "failed"
    | "cancelled"
    | "skipped"
    /** It ran, but nobody saw how it ended. */
    | "unknown";

/** Times are in ms. */
export interface LogStep {
    /** Null if only its lines were found. */
    name: string | null;
    state: LogStepState;
    startedAt: number | null;
    endedAt: number | null;
    hasLines: boolean;
}

export interface LogLine {
    /** Null for the further lines of a message. */
    at: number | null;
    /** Anything that a program can print. */
    text: string;
}

/** Lines of a step that follow each other. They are numbered from 0. */
export interface LogLines {
    first: number;
    /** The oldest line that can still be asked for. */
    oldest: number;
    lines: LogLine[];
}

export interface ShownLogLines extends LogLines {
    step: number;
    /** The lines after `lines`. They may still change, so they come again each time. */
    newest: LogLine[];
}

export interface JobLog {
    /** `unavailable`: the runner's files aren't there, or look different from what the app knows. */
    state: "waiting" | "following" | "ended" | "unavailable";
    /** The log ended before the job did, so its last lines are missing. */
    isIncomplete: boolean;
    steps: LogStep[];
    /** The step that is worth looking at now. */
    current: number | null;
    shown: ShownLogLines | null;
}

export interface WantedLogLines {
    /** Null for the current one. */
    step: number | null;
    /** The first line that is missing, or null to get the last ones. */
    from: number | null;
}

/** Lines from somewhere in a step. */
export interface LogPart extends LogLines {
    /** The number after the last line of the step. */
    end: number;
}

/** Where a line is. */
export interface LogPlace {
    /** The position of the step. */
    step: number;
    /** Its number, counted from 0. */
    line: number;
}

/** The lines of a step that have the text of a search. */
export interface StepHits {
    step: number;
    lines: number[];
}

/** What went wrong in a job that failed. */
export interface FailureSummary {
    /** The position of the step that failed, or null if the log doesn't say which one did. */
    step: number | null;
    /** The step and its last lines, as text that makes sense without the app. */
    text: string;
}

/** The logs of the running jobs and the saved ones of jobs that are over. */
export interface JobLogApi {
    /** The jobs that have a log. */
    jobLogs(): Promise<number[]>;
    jobLog(jobId: number, wanted: WantedLogLines): Promise<JobLog>;
    earlierLogLines(jobId: number, step: number, before: number): Promise<LogLines>;
    logLinesFrom(jobId: number, step: number, from: number): Promise<LogPart>;
    /** Searches all steps for plain text. Capital letters don't matter. */
    searchLog(jobId: number, text: string): Promise<StepHits[]>;
    /** Null if the log marks no error. */
    firstLogError(jobId: number): Promise<LogPlace | null>;
    /** Null if the job isn't known to have failed. */
    failureSummary(jobId: number): Promise<FailureSummary | null>;
    /** Copies the text of a summary as the user sees it. */
    copyFailureSummary(text: string): Promise<void>;
    /** Copies all lines of a step, also those that the window doesn't have. */
    copyLogStep(jobId: number, step: number): Promise<void>;
    /** Asks where to save all steps as a text file. Null if the user cancelled. */
    exportLog(jobId: number): Promise<string | null>;
}

export const jobLogApi: JobLogApi = {
    jobLogs: () => invoke("job_logs"),
    jobLog: (jobId, wanted) => invoke("job_log", { jobId, wanted }),
    earlierLogLines: (jobId, step, before) => invoke("earlier_log_lines", { jobId, step, before }),
    logLinesFrom: (jobId, step, from) => invoke("log_lines_from", { jobId, step, from }),
    searchLog: (jobId, text) => invoke("search_log", { jobId, text }),
    firstLogError: (jobId) => invoke("first_log_error", { jobId }),
    failureSummary: (jobId) => invoke("failure_summary", { jobId }),
    copyFailureSummary: (text) => invoke("copy_failure_summary", { text }),
    copyLogStep: (jobId, step) => invoke("copy_log_step", { jobId, step }),
    exportLog: (jobId) => invoke("export_log", { jobId }),
};
