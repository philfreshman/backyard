import { describe, expect, it } from "vitest";
import type { EngineStatus, GuideSnapshot, RepositoryCheck, RunView } from "../src/api";
import { currentStep, type GuideFacts, isStepDone } from "../src/features/guide/guide-steps";

const engine = (state: "healthy" | "unreachable"): EngineStatus => ({
    choice: { mode: "auto" },
    engines: [],
    socket: "/o.sock",
    health:
        state === "healthy"
            ? { state, product: "OrbStack", version: "27", apiVersion: "1.47" }
            : { state, error: "no answer" },
});
const repository = { installationId: 5, name: "octo/one" };
const guide = (overrides: Partial<GuideSnapshot> = {}): GuideSnapshot => ({
    revision: 1,
    view: "open",
    repository: null,
    firstJobRan: false,
    run: null,
    worker: null,
    image: { name: "notStarted" },
    ...overrides,
});
const check = (...states: ("ready" | "not_set_up" | "needs_fix")[]): RepositoryCheck => ({
    state: null,
    workflows: states.map((state, index) => ({
        name: `${index}.yml`,
        outcome: { checked: { state, problems: [], jobs: [] } },
        setup: null,
    })),
    starter: null,
    image: null,
});
const run = (name: "approved" | "running"): RunView => ({
    runId: 1,
    repository: "octo/one",
    state: { name },
    ranHere: name === "running",
});
const links = [{ installationId: 5, repositories: ["octo/one"] }];

const facts = (overrides: Partial<GuideFacts> = {}): GuideFacts => ({
    engine: null,
    links: [],
    guide: guide(),
    workflows: null,
    isChoosingRepository: false,
    ...overrides,
});
const linked = { engine: engine("healthy"), links, guide: guide({ repository }) };

describe("currentStep", () => {
    it.each<[string, Partial<GuideFacts>, string]>([
        ["nothing is known yet", {}, "engine"],
        ["the engine doesn't answer", { engine: engine("unreachable") }, "engine"],
        ["the engine answers", { engine: engine("healthy") }, "github"],
        ["no repository is chosen", { ...linked, guide: guide() }, "repository"],
        ["the workflows haven't been read", linked, "workflow"],
        ["no workflow is set up", { ...linked, workflows: check("not_set_up") }, "workflow"],
        ["there is no workflow", { ...linked, workflows: check() }, "workflow"],
        [
            "one workflow is ready and another isn't",
            { ...linked, workflows: check("needs_fix", "ready") },
            "firstRun",
        ],
        [
            "a run asked Backyard although the default branch isn't set up",
            { ...linked, guide: guide({ repository, run: run("approved") }) },
            "firstRun",
        ],
        [
            "only someone else's run asked, and the default branch isn't set up",
            {
                ...linked,
                guide: guide({
                    repository,
                    run: {
                        ...run("approved"),
                        state: { name: "refused", reason: "actor_not_owner" },
                    },
                }),
            },
            "workflow",
        ],
        [
            "the user wants another repository",
            { ...linked, workflows: check("ready"), isChoosingRepository: true },
            "repository",
        ],
        [
            "the engine stopped later",
            { ...linked, engine: engine("unreachable"), workflows: check("ready") },
            "engine",
        ],
    ])("when %s", (_, known, step) => {
        expect(currentStep(facts(known))).toBe(step);
    });

    it("is over once a job ran here, whatever is running now", () => {
        const over = facts({ guide: guide({ firstJobRan: true }) });

        expect(currentStep(over)).toBeNull();
        expect(isStepDone("engine", over)).toBe(true);
        expect(isStepDone("workflow", over)).toBe(true);
    });
});

describe("isStepDone", () => {
    it("ticks off what is done, also after an unfinished step", () => {
        const known = facts({ ...linked, engine: engine("unreachable") });

        expect(isStepDone("engine", known)).toBe(false);
        expect(isStepDone("github", known)).toBe(true);
        expect(isStepDone("repository", known)).toBe(true);
        expect(isStepDone("firstRun", known)).toBe(false);
    });
});
