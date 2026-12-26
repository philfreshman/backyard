// @vitest-environment happy-dom
import { beforeEach, describe, expect, it, vi } from "vitest";
import type {
    ClaudeApi,
    ClaudeFailure,
    ClaudePreview,
    ClaudeProposal,
    Refusal,
    SetupAnswer,
    WorkflowFileCheck,
} from "../src/api";
import { type SetupApi, setupView } from "../src/features/workflows/workflow-setup";
import { claudeApi } from "./support/claude";
import { pullRequestApi } from "./support/pull-requests";

const REFUSAL: Refusal = { code: "computed_runner", job: "test", line: 5, problems: [] };
const FILE: WorkflowFileCheck = {
    name: "ci.yml",
    outcome: { checked: { state: "not_set_up", problems: [], jobs: [] } },
    setup: {
        refusal: null,
        jobs: [
            { id: "test", choice: { needs_claude: REFUSAL } },
            { id: "lint", choice: "available" },
        ],
    },
};
const REFUSED: SetupAnswer = {
    version: "v1",
    outcome: { refused: REFUSAL },
    claudeCanTry: true,
};
const FIXED: SetupAnswer = {
    version: "v2",
    outcome: { proposal: { text: "", rows: [], notes: [] } },
    claudeCanTry: false,
};
const PREVIEW: ClaudePreview = {
    version: "v1",
    instructions: "Backyard's rules",
    message: 'The jobs the user chose: ["test"]\non: push\n',
    isInstalled: true,
};
const PROPOSED: ClaudeProposal = {
    id: "p1",
    reviewed: {
        proposal: {
            text: "new",
            rows: [
                { change: "added", before: null, after: { number: 1, text: "    needs: pick" } },
            ],
            notes: [{ code: "misses_pick", job: "all-green", detail: "test" }],
        },
        changes: [{ job: "test", what: "Only Linux moves.", why: "macOS can't run here." }],
        leftAlone: [{ job: "lint", why: "You didn't choose it." }],
        unsure: ["Look at the first run. <b>x</b>"],
    },
    processor: "arm",
};

function fakeApi() {
    return {
        ...pullRequestApi(),
        ...claudeApi(),
        openOnGithub: async () => {},
        proposeWorkflow: vi.fn<SetupApi["proposeWorkflow"]>(async () => REFUSED),
        editWorkflowOnGithub: vi.fn<SetupApi["editWorkflowOnGithub"]>(async () =>
            Promise.reject("not expected"),
        ),
    };
}

let api: ReturnType<typeof fakeApi>;
let view: HTMLElement;

beforeEach(() => {
    api = fakeApi();
    api.previewForClaude.mockResolvedValue({ preview: PREVIEW });
    api.askClaude.mockResolvedValue({ proposed: PROPOSED });
    const shown = setupView(FILE, { installationId: 5, repository: "octo/one" }, api);
    if (!shown) throw new Error("nothing to set up");
    view = shown;
    document.body.replaceChildren(view);
});

const CHOICE = { installationId: 5, repository: "octo/one", file: "ci.yml", jobs: ["test"] };
const flush = () => new Promise((resolve) => setTimeout(resolve, 0));
const status = () => view.querySelector("[role=status]")?.textContent ?? "";
const text = () => view.textContent ?? "";
const box = (job: string) =>
    [...view.querySelectorAll("input")].find((input) => input.value === job) as HTMLInputElement;
const button = (label: RegExp) =>
    [...view.querySelectorAll("button")].find((node) => label.test(node.textContent ?? ""));

async function click(label: RegExp) {
    const found = button(label);
    if (!found) throw new Error(`no button ${label}`);
    found.focus();
    found.click();
    await flush();
}

const LOOK = /See what Claude would get/;
const SEND = /Send to Claude/;
const CANCEL = /^Cancel$/;
const COPY = /Copy the new file/;

async function offered() {
    box("test").click();
    await click(/Show the change/);
}

async function previewed() {
    await offered();
    await click(LOOK);
}

async function answered() {
    await previewed();
    await click(SEND);
}

/** Sends, and answers when the test says so. */
async function waiting() {
    let answer: (outcome: Awaited<ReturnType<ClaudeApi["askClaude"]>>) => void = () => {};
    api.askClaude.mockReturnValueOnce(new Promise((resolve) => (answer = resolve)));
    await answered();
    return async (outcome: Parameters<typeof answer>[0]) => {
        answer(outcome);
        await flush();
    };
}

describe("the offer", () => {
    it("comes with the reason why the fixed change doesn't work", async () => {
        expect(box("test").disabled).toBe(false);
        const reason = document.getElementById(box("test").getAttribute("aria-describedby") ?? "");
        expect(reason?.textContent).toMatch(/runs-on.*Claude/);

        await offered();

        expect(status()).toMatch(/can't make this change/);
        expect(button(LOOK)).toBeDefined();
        expect(api.previewForClaude).not.toHaveBeenCalled();
    });

    it("isn't made where Claude can't help either", async () => {
        api.proposeWorkflow.mockResolvedValue({ ...REFUSED, claudeCanTry: false });

        await offered();

        expect(button(LOOK)).toBeUndefined();
    });

    it("isn't made when the fixed change works", async () => {
        api.proposeWorkflow.mockResolvedValue(FIXED);

        await offered();

        expect(button(LOOK)).toBeUndefined();
        expect(button(COPY)).toBeDefined();
    });
});

describe("before anything is sent", () => {
    it("shows the whole question", async () => {
        await previewed();

        expect(api.previewForClaude).toHaveBeenCalledWith(CHOICE);
        const texts = [...view.querySelectorAll("pre")].map((node) => node.textContent);
        expect(texts).toEqual([PREVIEW.message, PREVIEW.instructions]);
        expect(text()).toMatch(/Anthropic/);
        expect(text()).toMatch(/plan or account/);
        expect(api.askClaude).not.toHaveBeenCalled();
    });

    it("sends the note with it", async () => {
        await previewed();
        const note = view.querySelector("textarea") as HTMLTextAreaElement;
        expect(note.labels?.[0]?.textContent).toMatch(/note/i);
        note.value = "Leave Node 22 on GitHub.";

        await click(SEND);

        expect(api.askClaude).toHaveBeenCalledWith(CHOICE, "v1", "Leave Node 22 on GitHub.");
    });

    it("says how to get Claude Code when it isn't installed", async () => {
        api.previewForClaude.mockResolvedValueOnce({ preview: { ...PREVIEW, isInstalled: false } });

        await previewed();

        expect(button(SEND)).toBeUndefined();
        expect(text()).toMatch(/isn't installed/);
        await click(/Look again/);
        expect(button(SEND)).toBeDefined();
    });

    it("shows the change that works by now", async () => {
        api.previewForClaude.mockResolvedValue({ outdated: FIXED });

        await previewed();

        expect(status()).toMatch(/changed on GitHub.*Nothing was sent/);
        expect(button(COPY)).toBeDefined();
    });
});

describe("while Claude thinks", () => {
    it("can be cancelled", async () => {
        const answer = await waiting();
        expect(status()).toMatch(/few minutes/);
        expect(button(SEND)).toBeUndefined();
        expect(document.activeElement).toBe(button(CANCEL));

        await click(CANCEL);
        expect(api.cancelClaude).toHaveBeenCalledOnce();
        await answer({ failed: { code: "cancelled" } });

        expect(status()).toMatch(/Cancelled/);
        expect(document.activeElement).toBe(button(SEND));
    });

    it("ends when other jobs are ticked", async () => {
        const answer = await waiting();

        box("lint").click();
        expect(api.cancelClaude).toHaveBeenCalledOnce();
        await answer({ proposed: PROPOSED });

        expect(view.querySelector("table")).toBeNull();
        expect(status()).toBe("");
    });

    it("ends when the panel goes away, as after another check of the repository", async () => {
        await waiting();

        // Drawing the list again takes it out and puts it back.
        document.body.replaceChildren();
        document.body.replaceChildren(view);
        await flush();
        expect(api.cancelClaude).not.toHaveBeenCalled();

        view.remove();
        await flush();
        expect(api.cancelClaude).toHaveBeenCalledOnce();
    });

    it("is only cancelled if there is something to cancel", async () => {
        await answered();

        box("lint").click();
        view.remove();
        await flush();

        expect(api.cancelClaude).not.toHaveBeenCalled();
    });
});

describe("the answer", () => {
    it("has a reason for each job, and what to check", async () => {
        await answered();

        expect(text()).toMatch(/test: Only Linux moves\. macOS can't run here\./);
        expect(text()).toMatch(/lint: You didn't choose it\./);
        expect(view.querySelector("table")?.textContent).toContain("needs: pick");
        expect(text()).toMatch(/"all-green".*pick job fails/);
        expect(document.activeElement?.textContent).toMatch(/Claude's proposal/);
    });

    it("shows what Claude wrote as plain text", async () => {
        await answered();

        expect(text()).toContain("<b>x</b>");
        expect(view.querySelector("b")).toBeNull();
    });

    it.each([
        ["arm" as const, /ARM.*Intel/],
        ["x64" as const, /Intel or AMD.*Apple silicon.*ARM/],
    ])(
        "always warns about the processor (%s) and a failing pick job",
        async (processor, warning) => {
            api.askClaude.mockResolvedValue({ proposed: { ...PROPOSED, processor } });

            await answered();

            const warnings = [...view.querySelectorAll("[data-warning]")].map(
                (node) => node.textContent,
            );
            expect(warnings).toHaveLength(2);
            expect(warnings[0]).toMatch(warning);
            expect(warnings[1]).toMatch(/pick job fails.*green/);
        },
    );

    it("is copied by its id, and never offers a pull request", async () => {
        api.pullRequestAccess.mockResolvedValue({ state: "signedOut" });
        api.editClaudeProposalOnGithub.mockResolvedValue({ opened: { isEditor: true } });
        await answered();
        expect(button(/pull request/)).toBeUndefined();

        await click(COPY);

        expect(api.editClaudeProposalOnGithub).toHaveBeenCalledWith(CHOICE, "p1");
        expect(status()).toMatch(/clipboard.*Select everything/);
    });

    it("isn't copied when the file changed on GitHub", async () => {
        api.editClaudeProposalOnGithub.mockResolvedValue({ outdated: REFUSED });
        await answered();

        await click(COPY);

        expect(status()).toMatch(/changed on GitHub.*Nothing was copied/);
        expect(button(COPY)).toBeUndefined();
        expect(view.querySelector("table")).toBeNull();
        expect(button(LOOK)).toBeDefined();
    });

    it("can be that every job stays", async () => {
        const reviewed = {
            ...PROPOSED.reviewed,
            proposal: null,
            changes: [],
            leftAlone: [{ job: "test", why: "It needs an Intel processor." }],
        };
        api.askClaude.mockResolvedValue({ proposed: { ...PROPOSED, id: null, reviewed } });

        await answered();

        expect(status()).toMatch(/left the jobs as they are/);
        expect(text()).toMatch(/test: It needs an Intel processor\./);
        expect(button(COPY)).toBeUndefined();
        expect(view.querySelector("[data-warning]")).toBeNull();
    });

    it("isn't asked for when the file changed since the preview", async () => {
        api.askClaude.mockResolvedValue({ outdated: REFUSED });

        await answered();

        expect(status()).toMatch(/changed on GitHub.*Nothing was sent/);
        expect(button(LOOK)).toBeDefined();
    });

    it.each<[ClaudeFailure, RegExp]>([
        [{ code: "not_installed" }, /isn't installed/],
        [{ code: "not_signed_in" }, /run claude in a terminal and sign in/],
        [{ code: "limit_reached", detail: "It resets 3pm." }, /limit.*It resets 3pm\./],
        [{ code: "too_old" }, /too old.*claude update/],
        [{ code: "timed_out" }, /too long/],
        [{ code: "broke_rules" }, /twice.*doesn't show/],
        [{ code: "failed", detail: "No route." }, /No route\./],
    ])("says what went wrong: %o", async (failed, message) => {
        api.askClaude.mockResolvedValueOnce({ failed });

        await answered();

        expect(status()).toMatch(message);
        expect(button(COPY)).toBeUndefined();
        // Another try is one click away.
        await click(SEND);
        expect(button(COPY)).toBeDefined();
    });

    it("says when the file can't be read", async () => {
        api.askClaude.mockRejectedValue("GitHub is down");

        await answered();

        expect(status()).toContain("GitHub is down");
        expect(button(SEND)).toBeDefined();
    });
});
