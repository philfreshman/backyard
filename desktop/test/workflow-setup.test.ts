// @vitest-environment happy-dom
import { beforeEach, describe, expect, it, vi } from "vitest";
import type {
    Handover,
    JobCheck,
    JobChoice,
    Refusal,
    SetupAnswer,
    SetupOptions,
    WorkflowFileCheck,
} from "../src/api";
import { type SetupApi, setupView } from "../src/features/workflows/workflow-setup";
import { claudeApi } from "./support/claude";
import { pullRequestApi } from "./support/pull-requests";

const refusal = (overrides: Partial<Refusal>): Refusal => ({
    code: "computed_runner",
    job: null,
    line: null,
    problems: [],
    ...overrides,
});

const options = (jobs: Record<string, JobChoice>): SetupOptions => ({
    refusal: null,
    jobs: Object.entries(jobs).map(([id, choice]) => ({ id, choice })),
});

const file = (setup: SetupOptions | null, jobs: JobCheck[] = []): WorkflowFileCheck => ({
    name: "ci.yml",
    outcome: { checked: { state: "not_set_up", problems: [], jobs } },
    setup,
});

const proposal = (version = "v1", newLine = "    needs: pick"): SetupAnswer => ({
    version,
    claudeCanTry: false,
    outcome: {
        proposal: {
            text: "new file",
            notes: [],
            rows: [
                { change: "added", before: null, after: { number: 1, text: newLine } },
                {
                    change: "changed",
                    before: { number: 1, text: "    runs-on: ubuntu-latest" },
                    after: { number: 2, text: `    runs-on: \${{ needs.pick.outputs.runner }}` },
                },
            ],
        },
    },
});

let propose: ReturnType<typeof vi.fn<SetupApi["proposeWorkflow"]>>;
let edit: ReturnType<typeof vi.fn<SetupApi["editWorkflowOnGithub"]>>;

beforeEach(() => {
    propose = vi.fn<SetupApi["proposeWorkflow"]>(async () => proposal());
    edit = vi.fn<SetupApi["editWorkflowOnGithub"]>(async () => ({ opened: { isEditor: true } }));
});

const withoutPullRequests = { ...pullRequestApi(), ...claudeApi(), openOnGithub: async () => {} };
const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

function show(shown: WorkflowFileCheck): HTMLElement {
    const api = { ...withoutPullRequests, proposeWorkflow: propose, editWorkflowOnGithub: edit };
    const view = setupView(shown, { installationId: 5, repository: "octo/one" }, api);
    if (!view) throw new Error("nothing to set up");
    document.body.replaceChildren(view);
    return view;
}

const box = (view: HTMLElement, job: string) =>
    [...view.querySelectorAll("input")].find((input) => input.value === job) as HTMLInputElement;
const button = (view: HTMLElement, label: RegExp) =>
    [...view.querySelectorAll("button")].find((node) => label.test(node.textContent ?? ""));
const status = (view: HTMLElement) => view.querySelector("[role=status]")?.textContent ?? "";
const PROPOSE = /Show the change/;
const COPY = /Copy the new file/;

async function click(view: HTMLElement, label: RegExp) {
    button(view, label)?.click();
    await flush();
}

/** The view after the user ticked `test` and asked for the change. */
async function showProposal(): Promise<HTMLElement> {
    const view = show(file(options({ test: "available" })));
    box(view, "test").click();
    await click(view, PROPOSE);
    return view;
}

describe("choosing jobs", () => {
    it("lets the user tick the jobs that can run here", () => {
        const view = show(
            file(
                options({
                    test: "available",
                    lint: "already_set_up",
                    mac: { refused: refusal({ code: "cannot_run_here", job: "mac" }) },
                    matrix: { refused: refusal({ code: "computed_runner", job: "matrix" }) },
                }),
                [
                    {
                        id: "mac",
                        placement: "cannot_run_here",
                        blockers: [{ code: "macos", detail: "macos-latest" }],
                        partialBlockers: [],
                    },
                ],
            ),
        );

        const boxes = ["test", "lint", "mac", "matrix"].map((job) => box(view, job));
        expect(boxes.map((input) => input.disabled)).toEqual([false, true, true, true]);
        expect(boxes.map((input) => input.checked)).toEqual([false, true, false, false]);
        const reason = (job: string) =>
            document.getElementById(box(view, job).getAttribute("aria-describedby") ?? "")
                ?.textContent;
        expect(reason("mac")).toMatch(/can't run here.*macOS \(macos-latest\)/);
        expect(reason("matrix")).toMatch(/runs-on.*bigger change/);
        expect(reason("lint")).toMatch(/already/);
    });

    it("says why it can't change a file at all", () => {
        const view = show(file({ refusal: refusal({ code: "name_taken" }), jobs: [] }));

        expect(view.textContent).toMatch(/can't change this file.*already a job called "pick"/);
        expect(view.querySelector("input, button")).toBeNull();
    });

    it.each([
        ["was not read", null],
        ["has every job set up", options({ test: "already_set_up" })],
        [
            "is broken, which the check explains",
            { refusal: refusal({ code: "not_a_workflow" }), jobs: [] },
        ],
    ])("shows nothing for a file that %s", (_case, setup) => {
        const api = {
            ...withoutPullRequests,
            proposeWorkflow: propose,
            editWorkflowOnGithub: edit,
        };

        expect(
            setupView(file(setup), { installationId: 5, repository: "octo/one" }, api),
        ).toBeNull();
    });

    it("asks for a tick before it proposes anything", async () => {
        const view = show(file(options({ test: "available" })));

        await click(view, PROPOSE);

        expect(propose).not.toHaveBeenCalled();
        expect(status(view)).toMatch(/Tick at least one job/);
    });
});

describe("the proposal", () => {
    it("shows before and after for the ticked jobs", async () => {
        const view = await showProposal();

        expect(propose).toHaveBeenCalledWith({
            installationId: 5,
            repository: "octo/one",
            file: "ci.yml",
            jobs: ["test"],
        });
        expect(view.querySelector("table")?.textContent).toContain("needs: pick");
        expect(status(view)).toMatch(/adds 1 line and changes 1 line/);
    });

    it("tells what else the change means", async () => {
        const answer = proposal();
        if ("proposal" in answer.outcome)
            answer.outcome.proposal.notes = [
                { code: "loses_version", job: "test", detail: "ubuntu-22.04" },
                { code: "misses_pick", job: "all-green", detail: "test" },
            ];
        propose.mockResolvedValue(answer);

        const view = await showProposal();

        const notes = [...view.querySelectorAll("[data-note]")].map((note) => note.textContent);
        expect(notes[0]).toMatch(/"test".*ubuntu-22\.04.*ubuntu-latest/);
        expect(notes[1]).toMatch(/"all-green".*pick job fails.*"test"/);
    });

    it("says why there is none, and offers nothing to copy", async () => {
        propose.mockResolvedValue({
            version: "v1",
            claudeCanTry: false,
            outcome: {
                refused: refusal({
                    code: "still_has_problems",
                    problems: [{ code: "no_runs_on", job: "docs", line: 9, detail: null }],
                }),
            },
        });

        const view = await showProposal();

        expect(status(view)).toMatch(/still have problems/);
        expect(view.textContent).toMatch(/Line 9: Job "docs"/);
        expect(view.querySelector("table")).toBeNull();
        expect(button(view, COPY)).toBeUndefined();
    });

    it("says when the file can't be read", async () => {
        propose.mockRejectedValue("GitHub is down");

        const view = await showProposal();

        expect(status(view)).toContain("GitHub is down");
    });

    it("goes away when other jobs are ticked", async () => {
        const view = await showProposal();

        box(view, "test").click();

        expect(view.querySelector("table")).toBeNull();
        expect(button(view, COPY)).toBeUndefined();
    });

    it("isn't shown when other jobs were ticked in the meantime", async () => {
        let answer: (answer: SetupAnswer) => void = () => {};
        propose.mockReturnValue(new Promise((resolve) => (answer = resolve)));
        const view = await showProposal();

        box(view, "test").click();
        answer(proposal());
        await flush();

        expect(view.querySelector("table")).toBeNull();
    });
});

describe("a slow answer", () => {
    it("doesn't keep the user from asking about other jobs", async () => {
        propose.mockReturnValueOnce(new Promise(() => {}));
        const view = show(file(options({ test: "available", lint: "available" })));
        box(view, "test").click();
        await click(view, PROPOSE);
        await click(view, PROPOSE);
        expect(propose).toHaveBeenCalledOnce();

        box(view, "lint").click();
        await click(view, PROPOSE);

        expect(propose).toHaveBeenLastCalledWith(
            expect.objectContaining({ jobs: ["test", "lint"] }),
        );
        expect(view.querySelector("table")).not.toBeNull();
    });
});

describe("handing the file over", () => {
    it("copies the proposal the user saw and says what to do on GitHub", async () => {
        const view = await showProposal();

        await click(view, COPY);

        expect(edit).toHaveBeenCalledWith(expect.objectContaining({ jobs: ["test"] }), "v1");
        expect(status(view)).toMatch(/clipboard.*Select everything.*paste.*commit.*Check again/);
        expect(status(view)).not.toMatch(/pencil/);
    });

    it("mentions the pencil when GitHub only shows the file", async () => {
        edit.mockResolvedValue({ opened: { isEditor: false } });
        const view = await showProposal();

        await click(view, COPY);

        expect(status(view)).toMatch(/pencil.*Select everything/);
    });

    it("says so when copying failed", async () => {
        edit.mockRejectedValue("the new file couldn't be copied: no clipboard");
        const view = await showProposal();

        await click(view, COPY);

        expect(status(view)).toContain("couldn't be copied: no clipboard");
        expect(status(view)).not.toMatch(/paste/);
    });

    it("names the page when the browser didn't open", async () => {
        const handover: Handover = {
            only_copied: { url: "https://github.com/octo/one/edit/main/x", error: "no browser" },
        };
        edit.mockResolvedValue(handover);
        const view = await showProposal();

        await click(view, COPY);

        expect(status(view)).toMatch(/no browser.*https:\/\/github\.com\/octo\/one\/edit\/main\/x/);
    });

    it("shows a new proposal when the file changed on GitHub", async () => {
        edit.mockResolvedValueOnce({ outdated: proposal("v2", "    needs: [a, pick]") });
        const view = await showProposal();

        await click(view, COPY);

        expect(status(view)).toMatch(/changed on GitHub.*Nothing was copied/);
        expect(view.querySelector("table")?.textContent).toContain("needs: [a, pick]");

        await click(view, COPY);
        expect(edit).toHaveBeenLastCalledWith(expect.anything(), "v2");
    });

    it.each([
        ["the button for the new change", { outdated: proposal("v2") }, COPY],
        [
            "the button for another try",
            {
                outdated: {
                    version: "v2",
                    claudeCanTry: false,
                    outcome: { refused: refusal({ code: "unknown_job" }) },
                },
            },
            PROPOSE,
        ],
    ])("puts the keyboard focus on %s when the old one is gone", async (_case, handover, label) => {
        edit.mockResolvedValueOnce(handover);
        const view = await showProposal();
        button(view, COPY)?.focus();

        await click(view, COPY);

        expect(document.activeElement).toBe(button(view, label));
    });

    it("leaves the keyboard focus alone when it is somewhere else", async () => {
        edit.mockResolvedValueOnce({ outdated: proposal("v2") });
        const view = await showProposal();
        box(view, "test").focus();

        await click(view, COPY);

        expect(document.activeElement).toBe(box(view, "test"));
    });

    it("says that the copy is for the earlier ticks when others were ticked meanwhile", async () => {
        let finish: (handover: Handover) => void = () => {};
        edit.mockReturnValue(new Promise((resolve) => (finish = resolve)));
        const view = await showProposal();
        await click(view, COPY);

        box(view, "test").click();
        finish({ opened: { isEditor: true } });
        await flush();

        expect(status(view)).toMatch(/jobs you ticked before.*clipboard/);
        expect(status(view)).not.toMatch(/Select everything/);
    });

    it("copies once at a time", async () => {
        edit.mockReturnValue(new Promise(() => {}));
        const view = await showProposal();

        await click(view, COPY);
        await click(view, COPY);

        expect(edit).toHaveBeenCalledOnce();
    });
});
