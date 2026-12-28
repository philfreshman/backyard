import type {
    JobBlocker,
    JobCheck,
    Refusal,
    RepositoryCheck,
    SetupOptions,
    WorkflowCheck,
    WorkflowFileCheck,
    WorkflowProblem,
} from "../../src/api";
import { ALSO_READY, NEEDS_FIX, NOT_SET_UP, READY, WITHOUT_WORKFLOW } from "./repositories";
import { STARTER } from "./starter";

/** The job whose change is more than the fixed rules can do. */
export const MATRIX_JOB = "browsers";

const refusal = (code: Refusal["code"], job: string, line: number): Refusal => ({
    code,
    job,
    line,
    problems: [],
});

export const COMPUTED_RUNNER = refusal("computed_runner", MATRIX_JOB, 26);

const NEEDS_MAC: JobBlocker = { code: "macos", detail: "macos-latest" };
const NO_PERMISSION: WorkflowProblem = { code: "no_id_token", job: "pick", line: 6, detail: null };
const NO_PICK_JOB: WorkflowProblem = { code: "no_pick_job", job: null, line: null, detail: null };

const job = (
    id: string,
    placement: JobCheck["placement"],
    blockers: Partial<Pick<JobCheck, "blockers" | "partialBlockers">> = {},
): JobCheck => ({ id, placement, blockers: [], partialBlockers: [], ...blockers });

const checkedFile = (checked: WorkflowCheck, setup: SetupOptions): WorkflowFileCheck => ({
    name: "ci.yml",
    outcome: { checked },
    setup,
});

const ready: RepositoryCheck = {
    state: "ready",
    workflows: [
        checkedFile(
            {
                state: "ready",
                problems: [],
                jobs: [
                    job("pick", "pick"),
                    job("lint", "follows_pick"),
                    job("test", "follows_pick"),
                ],
            },
            {
                refusal: null,
                jobs: [
                    { id: "lint", choice: "already_set_up" },
                    { id: "test", choice: "already_set_up" },
                ],
            },
        ),
    ],
    starter: null,
    image: null,
};

const needsFix: RepositoryCheck = {
    state: "needs_fix",
    workflows: [
        checkedFile(
            {
                state: "needs_fix",
                problems: [NO_PERMISSION],
                jobs: [job("pick", "pick"), job("test", "follows_pick")],
            },
            { refusal: refusal("pick_needs_fix", "pick", 6), jobs: [] },
        ),
        { name: "generated.yml", outcome: { skipped: "too_large" }, setup: null },
    ],
    starter: null,
    image: null,
};

/** The file of workflow-change.diff, as it is before the change. */
const notSetUp: RepositoryCheck = {
    state: "not_set_up",
    workflows: [
        checkedFile(
            {
                state: "not_set_up",
                problems: [NO_PICK_JOB],
                jobs: [
                    job("test", "stays_on_github"),
                    job(MATRIX_JOB, "stays_on_github", { partialBlockers: [NEEDS_MAC] }),
                    job("app-store", "cannot_run_here", { blockers: [NEEDS_MAC] }),
                ],
            },
            {
                refusal: null,
                jobs: [
                    { id: "test", choice: "available" },
                    { id: MATRIX_JOB, choice: { needs_claude: COMPUTED_RUNNER } },
                    {
                        id: "app-store",
                        choice: { refused: refusal("cannot_run_here", "app-store", 33) },
                    },
                ],
            },
        ),
    ],
    starter: null,
    image: null,
};

const withoutWorkflow: RepositoryCheck = {
    state: "not_set_up",
    workflows: [],
    starter: STARTER,
    image: { language: "node", reference: "node:lts" },
};

/** What the app finds in each repository. */
export const CHECKS: ReadonlyMap<string, RepositoryCheck> = new Map([
    [READY, ready],
    [NEEDS_FIX, needsFix],
    [NOT_SET_UP, notSetUp],
    [WITHOUT_WORKFLOW, withoutWorkflow],
    [ALSO_READY, { ...ready, image: { language: "rust", reference: "rust:1" } }],
]);
