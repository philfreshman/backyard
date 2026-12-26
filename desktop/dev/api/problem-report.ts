import type { ProblemReport, ProblemReportApi, ReportPart } from "../../src/api";
import { READY } from "../data/repositories";

const part = (id: ReportPart["id"], title: string, text: string): ReportPart => ({
    id,
    title,
    text,
    textWithoutNames: text.replaceAll(READY, "repository-1"),
});

const REPORT: ProblemReport = {
    id: 1,
    parts: [
        part("versions", "Versions", "Backyard 0.1.0\nmacOS 27.3 (aarch64)"),
        part("engine", "Container engine", "Connected: Docker Engine - Community 29.0.1"),
        part("settings", "Settings", `{\n  "repositoryImages": { "${READY}": "node:lts" }\n}`),
        part("log", "App log", `info  Backyard 0.1.0 started\ninfo  job of ${READY} started`),
    ],
};

export const problemReportApi: ProblemReportApi = {
    prepareProblemReport: async () => REPORT,
    saveProblemReport: async () => "backyard-report.txt",
};
