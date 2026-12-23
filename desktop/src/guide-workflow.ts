import type { ChosenRepository, RepositoryCheck, WorkflowFileCheck } from "./api";
import { actionButton, paragraph } from "./guide-parts";
import { type SetupApi, setupView } from "./workflow-setup";
import { summaryText } from "./workflow-texts";
import { fileDetails } from "./workflows";

export interface WorkflowStepState {
  repository: ChosenRepository;
  /** Null until the files have been read. */
  check: RepositoryCheck | null;
  error: string | null;
  canChooseAnother: boolean;
}

export interface WorkflowStepActions {
  chooseAnother(): void;
  createWorkflow(): void;
  /** The user took a changed file to GitHub, so a commit is likely to follow. */
  onHandedOver(): void;
}

const GOES_ON =
  "Once it is on the default branch, this page goes on by itself. If you commit to a new branch, merge it first.";

/** Shows what the workflow files need before a job can run here. */
export function workflowStep(
  state: WorkflowStepState,
  actions: WorkflowStepActions,
  api: SetupApi,
): HTMLElement[] {
  const { check, error, canChooseAnother } = state;
  return [
    ...(error === null ? [] : [paragraph(`${error}. Backyard tries again by itself.`, "error")]),
    ...(check ? checkResult(check, state.repository, actions, api) : reading(error)),
    ...(canChooseAnother
      ? [actionButton("Choose another repository", () => actions.chooseAnother())]
      : []),
  ];
}

const reading = (error: string | null) =>
  error === null ? [paragraph("Reading the workflow files on GitHub…")] : [];

function checkResult(
  check: RepositoryCheck,
  repository: ChosenRepository,
  actions: WorkflowStepActions,
  api: SetupApi,
): HTMLElement[] {
  if (check.workflows.length === 0) return noWorkflow(repository, actions);
  const owner = { installationId: repository.installationId, repository: repository.name };
  const after = { nextStep: GOES_ON, onHandedOver: () => actions.onHandedOver() };
  const files = check.workflows.map((file) => ({ file, view: setupView(file, owner, api, after) }));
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
  setup?.refusal === null && setup.jobs.some(({ choice }) => choice === "available");

/** For a repository without any workflow. The starter workflows (#50) belong here. */
function noWorkflow({ name }: ChosenRepository, actions: WorkflowStepActions): HTMLElement[] {
  return [
    paragraph(
      `${name} has no workflow yet, so it has no jobs that could run here. A workflow is a file that tells GitHub what to do, for example to run your tests on every push.`,
    ),
    paragraph(
      "GitHub suggests some that fit the repository. Commit one, and Backyard shows here what to change in it.",
    ),
    actionButton("Choose a workflow on GitHub", () => actions.createWorkflow(), "primary"),
  ];
}
