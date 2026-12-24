import { vi } from "vitest";
import type { ProblemReport, ProblemReportApi } from "../../src/api";

export const report: ProblemReport = {
    id: 7,
    parts: [
        {
            id: "versions",
            title: "Versions",
            text: "Backyard 0.2.0",
            textWithoutNames: "Backyard 0.2.0",
        },
        {
            id: "log",
            title: "App log",
            text: "job of octo/tidepool",
            textWithoutNames: "job of repository-1",
        },
    ],
};

/** The part of the app shell that makes problem reports. */
export const problemReportApi = () => ({
    prepareProblemReport: vi.fn<ProblemReportApi["prepareProblemReport"]>(async () => report),
    saveProblemReport: vi.fn<ProblemReportApi["saveProblemReport"]>(async () => "report.txt"),
});
