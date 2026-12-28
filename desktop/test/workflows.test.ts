// @vitest-environment happy-dom
import { describe, expect, it, vi } from "vitest";
import type {
    Creation,
    JobCheck,
    RepositoryCheck,
    Starter,
    WorkflowCheck,
    WorkflowProblem,
} from "../src/api";
import { WorkflowChecks } from "../src/features/workflows/workflows";
import { claudeApi } from "./support/claude";
import { pullRequestApi } from "./support/pull-requests";

type Api = ConstructorParameters<typeof WorkflowChecks>[0];
type Check = Api["checkWorkflows"];
type Create = Api["createWorkflowOnGithub"];

const problem = (overrides: Partial<WorkflowProblem>): WorkflowProblem => ({
    code: "no_pick_job",
    job: null,
    line: null,
    detail: null,
    ...overrides,
});

const job = (id: string, overrides: Partial<JobCheck> = {}): JobCheck => ({
    id,
    placement: "stays_on_github",
    blockers: [],
    partialBlockers: [],
    ...overrides,
});

const oneFile = (check: Partial<WorkflowCheck>, name = "ci.yml"): RepositoryCheck => {
    const checked: WorkflowCheck = { state: "ready", problems: [], jobs: [], ...check };
    return {
        state: checked.state,
        workflows: [{ name, outcome: { checked }, setup: null }],
        starter: null,
        image: null,
    };
};

/** The checks of an app that can check, but isn't asked for a proposal. */
const checksWith = (checkWorkflows: Check, create?: Create, onChange?: () => void) => {
    const unexpected = async () => Promise.reject("not expected");
    const api: Api = {
        ...pullRequestApi(),
        ...claudeApi(),
        openOnGithub: unexpected,
        checkWorkflows,
        proposeWorkflow: unexpected,
        editWorkflowOnGithub: unexpected,
        createWorkflowOnGithub: create ?? unexpected,
    };
    return new WorkflowChecks(api, onChange);
};

const RUST_STARTER: Starter = {
    file: "ci.yml",
    text: "on: push\njobs: {}\n",
    branch: "main",
    languages: ["rust"],
    withoutTests: [],
};
const withStarter = (starter: Partial<Starter> = {}): RepositoryCheck => ({
    state: "not_set_up",
    workflows: [],
    starter: { ...RUST_STARTER, ...starter },
    image: null,
});

const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

/** The panel of one repository after its check came back with `result`. */
async function panelFor(result: RepositoryCheck, create?: Create): Promise<HTMLElement> {
    const panel = checksWith(async () => result, create).panel(5, "octo/one");
    await flush();
    return panel;
}

const text = (panel: HTMLElement, selector: string) =>
    panel.querySelector(selector)?.textContent?.trim();
const texts = (panel: HTMLElement, selector: string) =>
    [...panel.querySelectorAll(selector)].map((node) => node.textContent?.trim());
const againButton = (panel: HTMLElement) => panel.querySelector("button");

describe("workflow panel", () => {
    it.each([
        ["ready", "Ready"],
        ["needs_fix", "Needs a fix"],
        ["not_set_up", "Not set up"],
    ] as const)("shows the state %s", async (state, label) => {
        const panel = await panelFor(oneFile({ state }));

        expect(text(panel, "[data-check-state]")).toBe(label);
    });

    it("says so when a repository has no workflow", async () => {
        const panel = await panelFor(withStarter());

        expect(text(panel, "[data-check-state]")).toBe("Not set up");
        expect(text(panel, "[data-check-summary]")).toBe("This repository has no workflow yet.");
        expect(panel.querySelector("details")).toBeNull();
    });

    it("names the exact problem, the job and the line", async () => {
        const panel = await panelFor(
            oneFile({
                state: "needs_fix",
                problems: [
                    problem({ code: "no_needs_pick", job: "test", line: 12 }),
                    problem({ code: "fixed_runs_on", job: "lint", line: 20 }),
                ],
            }),
        );

        expect(text(panel, "[data-check-summary]")).toBe("2 problems in ci.yml.");
        const [first, second] = texts(panel, "[data-problem]");
        expect(first).toMatch(/^Line 12: .*"test".*needs/);
        expect(second).toMatch(/^Line 20: .*"lint".*runs-on/);
    });

    it("opens only the files that need a fix", async () => {
        const files = [
            ...oneFile({ state: "ready" }, "ready.yml").workflows,
            ...oneFile({ state: "needs_fix", problems: [problem({})] }, "broken.yml").workflows,
        ];
        const panel = await panelFor({
            state: "needs_fix",
            workflows: files,
            starter: null,
            image: null,
        });

        const isOpen = [...panel.querySelectorAll("details")].map((details) => details.open);
        expect(isOpen).toEqual([false, true]);
    });

    it("says which jobs can't run here and why", async () => {
        const panel = await panelFor(
            oneFile({
                jobs: [
                    job("pick", { placement: "pick" }),
                    job("test", {
                        placement: "follows_pick",
                        partialBlockers: [{ code: "windows", detail: "windows-latest" }],
                    }),
                    job("integration", {
                        placement: "cannot_run_here",
                        blockers: [
                            { code: "services", detail: null },
                            { code: "docker", detail: "docker build" },
                        ],
                    }),
                ],
            }),
        );

        expect(text(panel, "[data-check-summary]")).toBe("1 job can run on this machine.");
        const [, test, integration] = texts(panel, "[data-job]");
        expect(test).toMatch(/^test.*some variants.*Windows \(windows-latest\)/);
        expect(integration).toMatch(
            /^integration.*can't run here.*services.*Docker \(docker build\)/,
        );
    });

    it("explains a job that follows pick but can't run here", async () => {
        const panel = await panelFor(
            oneFile({
                state: "needs_fix",
                problems: [problem({ code: "cannot_run_here", job: "integration", line: 17 })],
                jobs: [
                    job("integration", {
                        placement: "follows_pick",
                        blockers: [{ code: "container", detail: null }],
                    }),
                ],
            }),
        );

        expect(text(panel, "[data-problem]")).toMatch(/"integration".*container/);
    });

    it("offers to change a file whose jobs can run here", async () => {
        const result = oneFile({ state: "not_set_up" });
        const setup = { refusal: null, jobs: [{ id: "test", choice: "available" as const }] };
        const panel = await panelFor({
            ...result,
            workflows: result.workflows.map((file) => ({ ...file, setup })),
        });

        expect(panel.querySelector<HTMLInputElement>("details input")?.value).toBe("test");
    });

    it("says which files were not checked", async () => {
        const panel = await panelFor({
            state: null,
            workflows: [{ name: "huge.yml", outcome: { skipped: "too_large" }, setup: null }],
            starter: null,
            image: null,
        });

        expect(text(panel, "[data-check-state]")).toBe("Not checked");
        expect(text(panel, "details")).toMatch(/huge\.yml.*too large/);
    });

    it("shows file content as text, never as HTML", async () => {
        const markup = "<img src=x onerror=alert(1)>";
        const panel = await panelFor(
            oneFile(
                {
                    state: "needs_fix",
                    problems: [problem({ code: "invalid_yaml", line: 1, detail: markup })],
                    jobs: [job(markup)],
                },
                markup,
            ),
        );

        expect(panel.querySelector("img")).toBeNull();
        expect(panel.textContent).toContain(markup);
    });
});

describe("checking", () => {
    it("says why a check failed and can try again", async () => {
        const check = vi
            .fn(async () => oneFile({}))
            .mockRejectedValueOnce("the Backyard worker is too old");
        const panel = checksWith(check).panel(5, "octo/one");
        await flush();
        expect(text(panel, "[data-check-state]")).toBe("Not checked");
        expect(text(panel, "[data-check-summary]")).toContain("the Backyard worker is too old");

        againButton(panel)?.click();
        await flush();

        expect(text(panel, "[data-check-state]")).toBe("Ready");
        expect(check).toHaveBeenCalledTimes(2);
    });

    it("names the repository on its button", async () => {
        const panel = await panelFor(oneFile({}));

        expect(againButton(panel)?.getAttribute("aria-label")).toBe("Check again: octo/one");
    });

    it("ignores the button while a check runs", async () => {
        const check = vi.fn(() => new Promise<RepositoryCheck>(() => {}));
        const panel = checksWith(check).panel(5, "octo/one");
        expect(text(panel, "[data-check-state]")).toBe("Checking");

        againButton(panel)?.click();

        expect(check).toHaveBeenCalledOnce();
    });

    it("keeps the result when the list is drawn again", async () => {
        const check = vi.fn(async () => oneFile({}));
        const checks = checksWith(check);
        const first = checks.panel(5, "octo/one");
        await flush();

        expect(checks.panel(5, "octo/one")).toBe(first);
        expect(check).toHaveBeenCalledOnce();
    });

    it("checks a repository anew after it was unlinked", async () => {
        const check = vi.fn(async () => oneFile({}));
        const checks = checksWith(check);
        checks.panel(5, "octo/one");
        await flush();

        checks.keepOnly([]);
        checks.panel(5, "octo/one");
        await flush();

        expect(check).toHaveBeenCalledTimes(2);
    });

    it("runs three checks at a time", async () => {
        const finish: (() => void)[] = [];
        const check = vi.fn(
            () =>
                new Promise<RepositoryCheck>((resolve) => finish.push(() => resolve(oneFile({})))),
        );
        const checks = checksWith(check);
        for (let i = 0; i < 5; i++) checks.panel(5, `octo/${i}`);
        expect(check).toHaveBeenCalledTimes(3);

        finish[0]?.();
        await flush();

        expect(check).toHaveBeenCalledTimes(4);
    });

    it("doesn't check a repository that was unlinked while it waited", async () => {
        const finish: (() => void)[] = [];
        const check = vi.fn(
            (_installationId: number, _repository: string) =>
                new Promise<RepositoryCheck>((resolve) => finish.push(() => resolve(oneFile({})))),
        );
        const checks = checksWith(check);
        for (const name of ["a", "b", "c", "gone", "kept"]) checks.panel(5, `octo/${name}`);

        checks.keepOnly([{ installationId: 5, repositories: ["octo/kept"] }]);
        finish[0]?.();
        await flush();

        const checked = check.mock.calls.map(([, repository]) => repository);
        expect(checked).toEqual(["octo/a", "octo/b", "octo/c", "octo/kept"]);
    });

    it("checks 25 repositories on its own and the others on request", async () => {
        const check = vi.fn(async () => oneFile({}));
        const checks = checksWith(check);
        const panels = Array.from({ length: 26 }, (_, i) => checks.panel(5, `octo/${i}`));
        await flush();
        expect(check).toHaveBeenCalledTimes(25);
        const last = panels[25] as HTMLElement;
        expect(text(last, "[data-check-state]")).toBe("Not checked");
        expect(text(last, "button")).toBe("Check");

        againButton(last)?.click();
        await flush();

        expect(text(last, "[data-check-state]")).toBe("Ready");
    });
});

describe("suggested workflow", () => {
    const introOf = async (starter: Partial<Starter>) =>
        text(await panelFor(withStarter(starter)), ".starter");
    const createButton = (panel: HTMLElement) =>
        panel.querySelector<HTMLButtonElement>(".starter button");

    /** What the panel says after the user took the file to GitHub. */
    async function statusAfter(create: Create): Promise<string | undefined> {
        const panel = await panelFor(withStarter(), create);
        createButton(panel)?.click();
        await flush();
        return text(panel, ".starter [role=status]");
    }

    it("shows the whole file with its name before anything opens", async () => {
        const create = vi.fn<Create>();
        const panel = await panelFor(withStarter(), create);

        expect(panel.querySelector(".starter pre")?.textContent).toBe(RUST_STARTER.text);
        expect(text(panel, ".starter figcaption")).toBe(".github/workflows/ci.yml");
        expect(create).not.toHaveBeenCalled();
    });

    it("names the languages it is for", async () => {
        expect(await introOf({ languages: ["rust"] })).toMatch(/found Rust\b/);
        expect(await introOf({ languages: ["node", "go", "rust"] })).toMatch(
            /found JavaScript or TypeScript, Go and Rust\b/,
        );
    });

    it("says that it is a general file when no language was recognised", async () => {
        const intro = await introOf({ languages: [] });

        expect(intro).toMatch(/no language .*general workflow/);
        expect(intro).toMatch(/Replace/);
    });

    it("blames the server, not the repository, when an old one can't tell", async () => {
        expect(await introOf({ languages: null })).toMatch(
            /server .*can't tell .*general workflow/,
        );
    });

    it("says what is left to fill in", async () => {
        expect(await introOf({ languages: ["node", "go"], withoutTests: ["node"] })).toMatch(
            /how the JavaScript or TypeScript tests run/,
        );
        expect(await introOf({ languages: ["go"] })).not.toMatch(/tests run/);
    });

    it("opens the file that is shown on GitHub", async () => {
        const create = vi.fn<Create>(async () => "filled_in");

        expect(await statusAfter(create)).toMatch(/filled in.*Commit it.*Check again/);
        expect(create).toHaveBeenCalledExactlyOnceWith("octo/one", RUST_STARTER);
    });

    it.each<[Creation, RegExp]>([
        ["name_filled_in", /clipboard.*Paste/],
        ["workflow_page", /clipboard.*set up a workflow yourself.*ci\.yml/],
    ])("asks the user to paste the file when GitHub shows %s", async (creation, message) => {
        expect(await statusAfter(async () => creation)).toMatch(message);
    });

    it("says why GitHub was not opened", async () => {
        expect(await statusAfter(async () => Promise.reject("no browser"))).toBe(
            "GitHub was not opened: no browser",
        );
    });

    it("isn't there for a repository that has a workflow", async () => {
        expect((await panelFor(oneFile({}))).querySelector(".starter")).toBeNull();
    });

    it("goes away when a later check fails", async () => {
        const check = vi.fn<Check>(async () => Promise.reject("offline"));
        check.mockResolvedValueOnce(withStarter());
        const panel = checksWith(check).panel(5, "octo/one");
        await flush();

        againButton(panel)?.click();
        await flush();

        expect(panel.querySelector(".starter")).toBeNull();
    });
});

describe("the image that fits a repository", () => {
    const GO_IMAGE = { language: "go", reference: "golang:1" } as const;

    it("is known from the last check, until that fails or the repository is unlinked", async () => {
        const onChange = vi.fn();
        const answer = vi.fn<Check>(async () => ({ ...oneFile({}), image: GO_IMAGE }));
        const checks = checksWith(answer, undefined, onChange);
        const panel = checks.panel(5, "octo/one");
        expect(checks.suggestedImage(5, "octo/one")).toBeNull();
        const checkAgain = async () => {
            againButton(panel)?.click();
            await flush();
        };

        await flush();
        expect(onChange).toHaveBeenCalled();
        expect(checks.suggestedImage(5, "octo/one")).toEqual(GO_IMAGE);
        expect(checks.suggestedImage(5, "octo/two")).toBeNull();

        answer.mockRejectedValueOnce("no connection");
        await checkAgain();
        expect(checks.suggestedImage(5, "octo/one")).toBeNull();

        await checkAgain();
        expect(checks.suggestedImage(5, "octo/one")).toEqual(GO_IMAGE);
        checks.keepOnly([]);
        expect(checks.suggestedImage(5, "octo/one")).toBeNull();
    });
});

describe("workflows that can't ask Backyard", () => {
    const lacksPermission = oneFile(
        {
            state: "needs_fix",
            problems: [
                problem({ code: "no_id_token", job: "pick" }),
                problem({ code: "no_pick_job" }),
            ],
        },
        "deploy.yml",
    );
    const links = [{ installationId: 5, repositories: ["octo/one"] }];

    it("are those whose pick job lacks the permission", async () => {
        const onChange = vi.fn();
        const checks = checksWith(async () => lacksPermission, undefined, onChange);

        checks.panel(5, "octo/one");
        await flush();

        expect(onChange).toHaveBeenCalled();
        expect(checks.cannotAsk()).toEqual([
            { repository: "octo/one", file: "deploy.yml", job: "pick" },
        ]);
    });

    it("are forgotten when a new check finds none, or fails, or the repository is unlinked", async () => {
        const answer = vi.fn<Check>(async () => lacksPermission);
        const checks = checksWith(answer);
        const panel = checks.panel(5, "octo/one");
        await flush();
        const checkAgain = async () => {
            panel.querySelector("button")?.click();
            await flush();
        };

        answer.mockResolvedValueOnce(oneFile({}));
        await checkAgain();
        expect(checks.cannotAsk()).toEqual([]);

        await checkAgain();
        expect(checks.cannotAsk()).toHaveLength(1);
        answer.mockRejectedValueOnce("no connection");
        await checkAgain();
        expect(checks.cannotAsk()).toEqual([]);

        await checkAgain();
        checks.keepOnly(links);
        expect(checks.cannotAsk()).toHaveLength(1);
        checks.keepOnly([]);
        expect(checks.cannotAsk()).toEqual([]);
    });
});
