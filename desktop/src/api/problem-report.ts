import { invoke } from "./invoke";

export type ReportPartId = "versions" | "engine" | "settings" | "log";

export interface ReportPart {
    id: ReportPartId;
    title: string;
    text: string;
    /** The same text without the names of repositories. */
    textWithoutNames: string;
}

/** The report of desktop/core/src/problem_report.rs. */
export interface ProblemReport {
    id: number;
    parts: ReportPart[];
}

export interface ReportChoice {
    /** The report that was shown. */
    id: number;
    parts: ReportPartId[];
    hideRepositories: boolean;
}

export interface ProblemReportApi {
    prepareProblemReport(): Promise<ProblemReport>;
    /** Asks where to save it. Returns the name of the file, or null if the user cancelled. */
    saveProblemReport(choice: ReportChoice): Promise<string | null>;
}

export const problemReportApi: ProblemReportApi = {
    prepareProblemReport: () => invoke("prepare_problem_report"),
    saveProblemReport: (choice) => invoke("save_problem_report", { choice }),
};
