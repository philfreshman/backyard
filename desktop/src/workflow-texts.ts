import type {
  BlockerCode,
  JobBlocker,
  JobCheck,
  ProblemCode,
  RepositoryCheck,
  SetupState,
  SkipReason,
  WorkflowProblem,
} from "./api";

export const NOT_CHECKED = "Not checked";

const STATE_LABELS: Record<SetupState, string> = {
  not_set_up: "Not set up",
  needs_fix: "Needs a fix",
  ready: "Ready",
};

export const stateLabel = (state: SetupState | null) =>
  state === null ? NOT_CHECKED : STATE_LABELS[state];

export const SKIP_TEXTS: Record<SkipReason, string> = {
  too_large: "Not checked, because the file is too large.",
  too_many_files: "Not checked, because the repository has too many workflow files.",
};

const count = (amount: number, noun: string) => `${amount} ${noun}${amount === 1 ? "" : "s"}`;

/** One sentence on all workflows of a repository. */
export function summaryText({ state, workflows }: RepositoryCheck): string {
  if (workflows.length === 0) return "This repository has no workflow yet.";
  const checked = workflows.flatMap(({ name, outcome }) =>
    "checked" in outcome ? [{ name, ...outcome.checked }] : [],
  );
  switch (state) {
    case "ready": {
      const jobs = checked.flatMap((file) => file.jobs);
      const here = jobs.filter((job) => job.placement === "follows_pick");
      return `${count(here.length, "job")} can run on this machine.`;
    }
    case "needs_fix": {
      const broken = checked.filter((file) => file.state === "needs_fix");
      const problems = broken.flatMap((file) => file.problems);
      const [first] = broken;
      const where =
        broken.length === 1 && first ? first.name : count(broken.length, "workflow file");
      return `${count(problems.length, "problem")} in ${where}.`;
    }
    case "not_set_up":
      return "No workflow has a pick job, so everything runs on GitHub.";
    case null:
      return "Some workflow files could not be checked.";
  }
}

type ProblemText = (job: string, detail: string, reasons: string) => string;

const PROBLEM_TEXTS: Record<ProblemCode, ProblemText> = {
  invalid_yaml: (_job, detail) => `GitHub can't read this file, it isn't valid YAML: ${detail}`,
  not_a_workflow: (_job, detail) => `The file has no "${detail}", so GitHub can't run it.`,
  no_runs_on: (job) => `Job ${job} has no "runs-on", so GitHub refuses the whole file.`,
  unknown_need: (job, detail) =>
    `Job ${job} waits for "${detail}" in its "needs", but there is no such job, so GitHub refuses the whole file.`,
  no_pick_job: () =>
    "There is no pick job that asks Backyard where to run, so everything in this file runs on GitHub.",
  no_id_token: (job) =>
    `Job ${job} lacks the permission "id-token: write", so it can't ask Backyard and everything runs on GitHub.`,
  no_runner_output: (job) =>
    `Job ${job} doesn't pass on Backyard's answer. Add the step's "runner" to its "outputs".`,
  nobody_asks_pick: () => "No other job uses the answer of the pick job.",
  no_needs_pick: (job) =>
    `Job ${job} uses the answer of the pick job without waiting for it. Add the pick job to its "needs".`,
  fixed_runs_on: (job) =>
    `Job ${job} has a fixed "runs-on", so it always runs on GitHub. Use the answer of the pick job instead.`,
  missing_braces: (job) =>
    `Job ${job} names the answer of the pick job without "\${{ }}" around it, so no runner ever fits.`,
  unknown_output: (job) =>
    `Job ${job} asks the pick job for an output that doesn't name the runner.`,
  extra_runner_labels: (job) =>
    `Job ${job} asks for more labels than the answer of the pick job, so no runner ever fits.`,
  cannot_run_here: (job, _detail, reasons) =>
    `Job ${job} can be sent to this machine, but it can't run here: ${reasons}. Give it a fixed "runs-on".`,
};

export function problemText({ code, job, line, detail }: WorkflowProblem, jobs: JobCheck[]) {
  const reasons = jobs.find(({ id }) => id === job)?.blockers ?? [];
  const text = PROBLEM_TEXTS[code](`"${job ?? ""}"`, detail ?? "", reasonsText(reasons));
  return line === null ? text : `Line ${line}: ${text}`;
}

const BLOCKER_TEXTS: Record<BlockerCode, string> = {
  macos: "it needs macOS",
  windows: "it needs Windows",
  services: 'it uses "services:"',
  container: 'it uses "container:"',
  docker: "it uses Docker",
  reusable_workflow: "it calls a reusable workflow",
  special_runner: "it needs a special runner",
  unknown_runner: "the file doesn't show which runner it needs",
};

const reasonsText = (blockers: JobBlocker[]) =>
  blockers
    .map(({ code, detail }) => BLOCKER_TEXTS[code] + (detail === null ? "" : ` (${detail})`))
    .join(", ");

const PLACEMENT_TEXTS: Record<JobCheck["placement"], string> = {
  pick: "asks Backyard where the other jobs run",
  follows_pick: "runs where the pick job says",
  stays_on_github: "always runs on GitHub",
  cannot_run_here: "always runs on GitHub",
};

/** Where a job runs, and what keeps it from running here. */
export function jobText({ placement, blockers, partialBlockers }: JobCheck): string {
  if (blockers.length > 0) return `can't run here: ${reasonsText(blockers)}`;
  const text = PLACEMENT_TEXTS[placement];
  if (partialBlockers.length === 0) return text;
  return `${text}; some variants can't run here: ${reasonsText(partialBlockers)}`;
}
