import { invoke } from "./invoke";

export type SetupState = "not_set_up" | "needs_fix" | "ready";

/** The codes of desktop/core/src/workflow/verdict.rs. */
export type ProblemCode =
    | "invalid_yaml"
    | "not_a_workflow"
    | "no_runs_on"
    | "unknown_need"
    | "circular_needs"
    | "no_pick_job"
    | "no_id_token"
    | "no_runner_output"
    | "nobody_asks_pick"
    | "no_needs_pick"
    | "fixed_runs_on"
    | "missing_braces"
    | "unknown_output"
    | "extra_runner_labels"
    | "cannot_run_here";

export interface WorkflowProblem {
    code: ProblemCode;
    /** The job it is about; null if it is about the whole file. */
    job: string | null;
    line: number | null;
    detail: string | null;
}

export type BlockerCode =
    | "macos"
    | "windows"
    | "services"
    | "container"
    | "docker"
    | "reusable_workflow"
    | "special_runner"
    | "unknown_runner";

/** Why a job can't run on this machine. */
export interface JobBlocker {
    code: BlockerCode;
    /** The label, action or command in the file that causes it. */
    detail: string | null;
}

export interface JobCheck {
    id: string;
    placement: "pick" | "follows_pick" | "stays_on_github" | "cannot_run_here";
    blockers: JobBlocker[];
    /** Why some variants of its matrix can't run here, when others can. */
    partialBlockers: JobBlocker[];
}

export interface WorkflowCheck {
    state: SetupState;
    problems: WorkflowProblem[];
    jobs: JobCheck[];
}

export type SkipReason = "too_large" | "too_many_files";

export interface WorkflowFileCheck {
    name: string;
    outcome: { checked: WorkflowCheck } | { skipped: SkipReason };
    /** What the app can change in the file; null if it was skipped. */
    setup: SetupOptions | null;
}

/** Why the app proposes no change; the codes of desktop/core/src/workflow/setup/refusal.rs. */
export type RefusalCode =
    | "not_a_workflow"
    | "unusual_layout"
    | "unreadable_characters"
    | "shared_text"
    | "called_by_others"
    | "name_taken"
    | "pick_needs_fix"
    | "several_picks"
    | "pick_can_be_skipped"
    | "nothing_ticked"
    | "unknown_job"
    | "cannot_run_here"
    | "computed_runner"
    | "runs_after_failures"
    | "looks_at_all_needs"
    | "nothing_to_change"
    | "still_has_problems"
    | "changes_too_much";

export interface Refusal {
    code: RefusalCode;
    /** The job it is about; null if it is about the whole file. */
    job: string | null;
    line: number | null;
    problems: WorkflowProblem[];
}

export type JobChoice =
    | "available"
    | "already_set_up"
    /** The fixed rules can't change it, for this reason. Claude might. */
    | { needs_claude: Refusal }
    | { refused: Refusal };

/** The jobs of a file that the user can tick. */
export interface SetupOptions {
    /** Why nothing in the file can be changed. */
    refusal: Refusal | null;
    jobs: { id: string; choice: JobChoice }[];
}

export type LineChange = "same" | "changed" | "added" | "removed";

interface FileLine {
    number: number;
    text: string;
}

/** What stands next to each other when two versions of a file are shown side by side. */
export interface ComparedRow {
    change: LineChange;
    before: FileLine | null;
    after: FileLine | null;
}

/** What a change means besides where the jobs run. */
export interface SetupNote {
    code: "loses_version" | "misses_pick";
    job: string;
    detail: string;
}

export interface Proposal {
    text: string;
    rows: ComparedRow[];
    notes: SetupNote[];
}

export interface SetupAnswer {
    /** Stands for the file on GitHub that the outcome is based on. */
    version: string;
    outcome: { proposal: Proposal } | { refused: Refusal };
    /** Whether to offer that Claude looks at it. */
    claudeCanTry: boolean;
}

/** The jobs the user ticked in a workflow file. */
export interface WorkflowChoice {
    installationId: number;
    repository: string;
    file: string;
    jobs: string[];
}

export type Handover =
    /** Copied, and the browser opened GitHub: its editor, or else a page that only shows the file. */
    | { opened: { isEditor: boolean } }
    | { only_copied: { url: string; error: string } }
    /** The file changed on GitHub since the proposal. Nothing was copied. */
    | { outdated: SetupAnswer };

export interface RepositoryCheck {
    /** Null when a file that was skipped could change the answer. */
    state: SetupState | null;
    workflows: WorkflowFileCheck[];
    /** A workflow to start with; null if the repository has one. */
    starter: Starter | null;
    /** The default image that fits; null if none does or if a workflow names one. */
    image: SuggestedImage | null;
}

export type Language = "node" | "python" | "ruby" | "go" | "rust";

/** An image of the list in the settings that fits the only language of a repository. */
export interface SuggestedImage {
    language: Language;
    reference: string;
}

/** A workflow for a repository that has none. */
export interface Starter {
    /** Its name in `.github/workflows/`. */
    file: string;
    text: string;
    /** The default branch; null if the worker doesn't name it. */
    branch: string | null;
    /** Null if the worker is too old to tell. */
    languages: Language[] | null;
    /** Where the user has to fill in how the tests run. */
    withoutTests: Language[];
}

/** What the user finds on GitHub. Unless the whole file is filled in, it is in the clipboard. */
export type Creation = "filled_in" | "name_filled_in" | "workflow_page";

/** The workflow files of the linked repositories, and the fixed rules that change them. */
export interface WorkflowApi {
    /** Whether the workflows of a linked repository can use Backyard. */
    checkWorkflows(installationId: number, repository: string): Promise<RepositoryCheck>;
    /** The change that lets the ticked jobs run on this machine, or why there is none. */
    proposeWorkflow(choice: WorkflowChoice): Promise<SetupAnswer>;
    /** Copies the changed file and opens GitHub, if the file is still the `version` shown. */
    editWorkflowOnGithub(choice: WorkflowChoice, version: string): Promise<Handover>;
    /** Opens GitHub's page for a new file with the suggested workflow. */
    createWorkflowOnGithub(repository: string, starter: Starter): Promise<Creation>;
}

export const workflowApi: WorkflowApi = {
    checkWorkflows: (installationId, repository) =>
        invoke("check_workflows", { installationId, repository }),
    proposeWorkflow: (choice) => invoke("propose_workflow", { choice }),
    editWorkflowOnGithub: (choice, version) =>
        invoke("edit_workflow_on_github", { choice, version }),
    createWorkflowOnGithub: (repository, starter) =>
        invoke("create_workflow_on_github", { repository, starter }),
};
