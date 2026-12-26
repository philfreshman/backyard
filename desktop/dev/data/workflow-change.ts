import type { SetupAnswer } from "../../src/api";
import { comparedRows } from "./compared-rows";
import diff from "./workflow-change.diff?raw";
import { COMPUTED_RUNNER } from "./workflow-checks";

export const WORKFLOW_VERSION = "v1";

const rows = comparedRows(diff);

export const PROPOSED: SetupAnswer = {
    version: WORKFLOW_VERSION,
    outcome: {
        proposal: {
            text: rows.flatMap(({ after }) => (after ? [`${after.text}\n`] : [])).join(""),
            rows,
            notes: [{ code: "loses_version", job: "test", detail: "ubuntu-24.04" }],
        },
    },
    claudeCanTry: false,
};

export const REFUSED: SetupAnswer = {
    version: WORKFLOW_VERSION,
    outcome: { refused: COMPUTED_RUNNER },
    claudeCanTry: true,
};
