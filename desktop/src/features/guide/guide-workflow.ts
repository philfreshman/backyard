import type { ChosenRepository, RepositoryCheck, WorkflowFileCheck } from "../../api";
import { actionButton, paragraph } from "../../shared/controls";
import { fileDetails } from "../workflows/file-details";
import { type StarterApi, starterView } from "../workflows/starter-workflow";
import { canBeTicked, type SetupApi, setupView } from "../workflows/workflow-setup";
import { summaryText } from "../workflows/workflow-texts";

export interface WorkflowStepState {
    repository: ChosenRepository;
    /** Null until the files have been read. */
    check: RepositoryCheck | null;
    /** The files could not be read, not even once. */
    hasFailed: boolean;
    canChooseAnother: boolean;
}

export interface WorkflowStepActions {
    chooseAnother(): void;
    createWorkflow(): void;
    /** The user took a changed file to GitHub, so a commit is likely to follow. */
    onHandedOver(): void;
    onPullRequest(number: number): void;
}

const GOES_ON =
    "Once it is on the default branch, this page goes on by itself. If you commit to a new branch, merge it first.";

/** Shows what the workflow files need before a job can run here. */
export function workflowStep(
    state: WorkflowStepState,
    actions: WorkflowStepActions,
    api: SetupApi & StarterApi,
): HTMLElement[] {
    const { check, hasFailed, canChooseAnother } = state;
    return [
        ...(check ? checkResult(check, state.repository, actions, api) : reading(hasFailed)),
        ...(canChooseAnother
            ? [actionButton("Choose another repository", () => actions.chooseAnother())]
            : []),
    ];
}

const reading = (hasFailed: boolean) =>
    hasFailed ? [] : [paragraph("Reading the workflow files on GitHub…")];

function checkResult(
    check: RepositoryCheck,
    repository: ChosenRepository,
    actions: WorkflowStepActions,
    api: SetupApi & StarterApi,
): HTMLElement[] {
    const owner = { installationId: repository.installationId, repository: repository.name };
    const after = {
        nextStep: GOES_ON,
        onHandedOver: () => actions.onHandedOver(),
        onPullRequest: (number: number) => actions.onPullRequest(number),
    };
    if (check.starter) {
        return noWorkflow(
            repository,
            starterView(check.starter, repository.name, api, after),
            actions,
        );
    }
    const files = check.workflows.map((file) => ({
        file,
        view: setupView(file, owner, api, after),
    }));
    const first = files.find(({ file }) => hasAvailableJob(file));
    return [
        paragraph(
            `A workflow file says where its jobs run. Tick the jobs that should run on this machine, and Backyard makes the change for you to look at. ${summaryText(check)}`,
        ),
        ...files.map(({ file, view }) => {
            const details = fileDetails(file, view) as HTMLDetailsElement;
            details.open ||= file === first?.file;
            return details;
        }),
    ];
}

const hasAvailableJob = ({ setup }: WorkflowFileCheck) =>
    setup?.refusal === null && setup.jobs.some(({ choice }) => canBeTicked(choice));

/** For a repository without any workflow. */
function noWorkflow(
    { name }: ChosenRepository,
    suggestion: HTMLElement,
    actions: WorkflowStepActions,
): HTMLElement[] {
    return [
        paragraph(
            `${name} has no workflow yet, so it has no jobs that could run here. A workflow is a file that tells GitHub what to do, for example to run your tests on every push.`,
        ),
        suggestion,
        paragraph(
            "GitHub has workflows to choose from too. If you commit one of those, Backyard shows here what to change in it.",
        ),
        actionButton("Choose a workflow on GitHub", () => actions.createWorkflow()),
    ];
}
