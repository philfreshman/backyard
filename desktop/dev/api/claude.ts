import type { ClaudeApi, ClaudePreview, ClaudeProposal } from "../../src/api";
import { WORKFLOW_VERSION } from "../data/workflow-change";
import { MATRIX_JOB } from "../data/workflow-checks";
import { nothing } from "./nothing";

const PREVIEW: ClaudePreview = {
    version: WORKFLOW_VERSION,
    instructions: "Change only where the chosen jobs run.\nThis computer has an ARM processor.",
    message: `The jobs the user chose: ["${MATRIX_JOB}"]\n\nname: CI\n…`,
    isInstalled: true,
};

const ANSWER: ClaudeProposal = {
    id: null,
    reviewed: {
        proposal: null,
        changes: [],
        leftAlone: [
            { job: MATRIX_JOB, why: "Half of its variants need macOS, which can't run here." },
        ],
        unsure: ["Two jobs, one for each system, would make this easier."],
    },
    processor: "arm",
};

export const claudeApi: ClaudeApi = {
    previewForClaude: async () => ({ preview: PREVIEW }),
    askClaude: async () => ({ proposed: ANSWER }),
    cancelClaude: nothing,
    editClaudeProposalOnGithub: async () => ({ opened: { isEditor: true } }),
};
