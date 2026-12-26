import type { EngineStatus, GuideSnapshot, LinkedInstallation, RepositoryCheck } from "../../api";

export const STEPS = ["engine", "github", "repository", "workflow", "firstRun"] as const;
export type Step = (typeof STEPS)[number];

export const STEP_TITLES: Record<Step, string> = {
    engine: "Container engine",
    github: "GitHub",
    repository: "Repository",
    workflow: "Workflow file",
    firstRun: "First run",
};

/** What the app found out. Every step is ticked off from these, never by the user. */
export interface GuideFacts {
    /** Null until it has been asked. */
    engine: EngineStatus | null;
    links: LinkedInstallation[];
    guide: GuideSnapshot;
    /** The workflows of the guide's repository; null until they have been read. */
    workflows: RepositoryCheck | null;
    /** The user went back to choose another repository. */
    isChoosingRepository: boolean;
}

export const engineAnswers = ({ engine }: Pick<GuideFacts, "engine">) =>
    engine?.health.state === "healthy";

/** One is enough for a first run. The others are the dashboard's business. */
const hasReadyWorkflow = (workflows: RepositoryCheck | null) =>
    workflows?.workflows.some(
        ({ outcome }) => "checked" in outcome && outcome.checked.state === "ready",
    ) ?? false;

/**
 * A run that was meant for this machine has a pick job, even if it isn't on the default branch
 * yet. One that was refused may be from someone else's branch: the user's own runs could still
 * lack the job.
 */
const hasOwnRun = ({ run }: GuideSnapshot) => run !== null && run.state.name !== "refused";

export function isStepDone(step: Step, facts: GuideFacts): boolean {
    const { guide, links, workflows } = facts;
    if (guide.firstJobRan) return true;
    switch (step) {
        case "engine":
            return engineAnswers(facts);
        case "github":
            return links.length > 0;
        case "repository":
            return guide.repository !== null && !facts.isChoosingRepository;
        case "workflow":
            return hasOwnRun(guide) || hasReadyWorkflow(workflows);
        case "firstRun":
            return false;
    }
}

/** The first step that isn't done, or null when the guide is over. */
export const currentStep = (facts: GuideFacts): Step | null =>
    STEPS.find((step) => !isStepDone(step, facts)) ?? null;
