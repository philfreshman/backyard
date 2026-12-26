import type { WorkflowApi } from "../../src/api";
import { PROPOSED, REFUSED } from "../data/workflow-change";
import { CHECKS, MATRIX_JOB } from "../data/workflow-checks";

export const workflowApi: WorkflowApi = {
    checkWorkflows: async (_installationId, repository) => {
        const check = CHECKS.get(repository);
        if (!check) throw new Error(`there is no made-up check of ${repository}`);
        return check;
    },
    proposeWorkflow: async ({ jobs }) => (jobs.includes(MATRIX_JOB) ? REFUSED : PROPOSED),
    editWorkflowOnGithub: async () => ({ opened: { isEditor: true } }),
    createWorkflowOnGithub: async () => "filled_in",
};
