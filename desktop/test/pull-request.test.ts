// @vitest-environment happy-dom
import { beforeEach, describe, expect, it, vi } from "vitest";
import type {
    PullRequestAccess,
    PullRequestAnswer,
    PullRequestRefusal,
    SetupAnswer,
    SignInEnd,
    WorkflowFileCheck,
} from "../src/api";
import { type SetupApi, setupView } from "../src/features/workflows/workflow-setup";
import { claudeApi } from "./support/claude";
import { pullRequestApi } from "./support/pull-requests";

const FILE: WorkflowFileCheck = {
    name: "ci.yml",
    outcome: { checked: { state: "not_set_up", problems: [], jobs: [] } },
    setup: { refusal: null, jobs: [{ id: "test", choice: "available" }] },
};

const proposal = (version: string, line = "needs: pick"): SetupAnswer => ({
    version,
    claudeCanTry: false,
    outcome: {
        proposal: {
            text: "new file",
            notes: [],
            rows: [{ change: "added", before: null, after: { number: 1, text: line } }],
        },
    },
});

function fakeApi() {
    return {
        proposeWorkflow: vi.fn<SetupApi["proposeWorkflow"]>(async () => proposal("v1")),
        editWorkflowOnGithub: vi.fn<SetupApi["editWorkflowOnGithub"]>(async () => ({
            opened: { isEditor: true },
        })),
        openOnGithub: vi.fn<SetupApi["openOnGithub"]>(async () => {}),
        ...pullRequestApi(),
        ...claudeApi(),
    };
}

let api: ReturnType<typeof fakeApi>;
let view: HTMLElement;

beforeEach(() => {
    api = fakeApi();
});

const flush = () => new Promise((resolve) => setTimeout(resolve, 0));
const text = () => view.textContent ?? "";
const status = () => view.querySelector("[role=status]")?.textContent ?? "";
const button = (label: RegExp) =>
    [...view.querySelectorAll("button")].find(
        (node) => label.test(node.textContent ?? "") && !node.closest("[hidden]"),
    );
async function click(label: RegExp) {
    const found = button(label);
    if (!found) throw new Error(`no button ${label}`);
    found.focus();
    found.click();
    await flush();
}

const OPEN = /Open the pull request for me/;
const COPY = /Copy the new file/;
const GO_ON = /Go on to GitHub/;

/** The view after the user ticked `test` and asked for the change. */
async function showChange(after?: Parameters<typeof setupView>[3]) {
    const shown = setupView(FILE, { installationId: 5, repository: "octo/one" }, api, after);
    if (!shown) throw new Error("nothing to set up");
    view = shown;
    document.body.replaceChildren(view);
    view.querySelector("input")?.click();
    await click(/Show the change/);
}

const signedIn = () =>
    api.pullRequestAccess.mockResolvedValue({ state: "signedIn", login: "octo" });
const signedOut = () => api.pullRequestAccess.mockResolvedValue({ state: "signedOut" });

describe("the button", () => {
    it("isn't there while Backyard has no GitHub App for it", async () => {
        await showChange();

        expect(button(OPEN)).toBeUndefined();
        expect(button(COPY)).toBeDefined();
    });

    it("isn't there when the app can't tell, and copying still works", async () => {
        api.pullRequestAccess.mockRejectedValue("no such command");
        await showChange();

        expect(button(OPEN)).toBeUndefined();
        await click(COPY);
        expect(status()).toMatch(/clipboard/);
    });

    it("asks for no new sign-in while the keychain can't be read", async () => {
        api.pullRequestAccess.mockResolvedValue({ state: "unreadable", error: "it is locked" });
        await showChange();

        await click(OPEN);

        expect(status()).toMatch(/not opened.*it is locked/);
        expect(button(GO_ON)).toBeUndefined();
        expect(api.openPullRequest).not.toHaveBeenCalled();
    });

    it("opens the pull request with one click", async () => {
        signedIn();
        await showChange();
        expect(text()).toMatch(/as octo/);

        await click(OPEN);

        expect(api.openPullRequest).toHaveBeenCalledExactlyOnceWith(
            { installationId: 5, repository: "octo/one", file: "ci.yml", jobs: ["test"] },
            "v1",
        );
        expect(status()).toMatch(/Pull request #12 is open.*Merge it.*Check again/);
        await click(/pull request #12/);
        expect(api.openOnGithub).toHaveBeenCalledWith("octo/one", {
            name: "pullRequest",
            number: 12,
        });
    });

    it("says that the pull request's own run can already come to this machine", async () => {
        signedIn();
        await showChange();

        expect(text()).toMatch(
            /should count as started by the account you sign in with.*can already run on this machine/,
        );
    });

    it("says when the pull request was open already", async () => {
        signedIn();
        api.openPullRequest.mockResolvedValue({ opened: { number: 7, isNew: false } });
        await showChange();

        await click(OPEN);

        expect(status()).toMatch(/already.*#7/);
    });

    it("opens one at a time", async () => {
        signedIn();
        api.openPullRequest.mockReturnValue(new Promise(() => {}));
        await showChange();

        await click(OPEN);
        await click(OPEN);

        expect(api.openPullRequest).toHaveBeenCalledOnce();
    });

    it("opens nothing when other jobs are ticked while the keychain still asks", async () => {
        signedIn();
        await showChange();
        let answer: (access: PullRequestAccess) => void = () => {};
        api.pullRequestAccess.mockReturnValue(new Promise((resolve) => (answer = resolve)));

        await click(OPEN);
        view.querySelector("input")?.click();
        answer({ state: "signedIn", login: "octo" });
        await flush();

        expect(api.openPullRequest).not.toHaveBeenCalled();
    });

    it("tells who shows the view about the pull request", async () => {
        signedIn();
        const onPullRequest = vi.fn();
        await showChange({ nextStep: "This page goes on by itself.", onPullRequest });

        await click(OPEN);

        expect(onPullRequest).toHaveBeenCalledWith(12);
        expect(status()).toMatch(/Merge it.*goes on by itself/);
    });
});

describe("before the first use", () => {
    it("says what GitHub will ask for and why, and asks GitHub for nothing yet", async () => {
        signedOut();
        await showChange();

        await click(OPEN);

        for (const access of [/Contents/, /Workflows/, /Pull requests/])
            expect(text()).toMatch(access);
        expect(text()).toMatch(/keychain/);
        expect(text()).toMatch(/server never gets it/);
        expect(document.activeElement?.tagName).toBe("H3");
        expect(api.startPullRequestSignIn).not.toHaveBeenCalled();
        expect(api.openPullRequest).not.toHaveBeenCalled();
    });

    it("goes back with Not now", async () => {
        signedOut();
        await showChange();
        await click(OPEN);

        await click(/Not now/);

        expect(button(GO_ON)).toBeUndefined();
        expect(document.activeElement).toBe(button(OPEN));
    });

    it("shows the code, waits for GitHub and then opens the pull request", async () => {
        let finish: (end: SignInEnd) => void = () => {};
        api.finishPullRequestSignIn.mockReturnValue(new Promise((resolve) => (finish = resolve)));
        signedOut();
        await showChange();
        await click(OPEN);
        signedIn();

        await click(GO_ON);
        expect(text()).toContain("WORD-CODE");
        await click(/Copy the code/);
        expect(api.enterCodeOnGithub).toHaveBeenCalledWith("WORD-CODE");
        expect(api.openPullRequest).not.toHaveBeenCalled();
        finish("signed_in");
        await flush();

        expect(status()).toMatch(/#12 is open/);
        expect(text()).not.toContain("WORD-CODE");
    });

    it.each([
        ["denied", /didn't get access/],
        ["expired", /code expired/],
    ] as const)("says when the sign-in was %s", async (end, expected) => {
        api.finishPullRequestSignIn.mockResolvedValue(end);
        signedOut();
        await showChange();
        await click(OPEN);

        await click(GO_ON);

        expect(status()).toMatch(expected);
        expect(api.openPullRequest).not.toHaveBeenCalled();
        expect(document.activeElement).toBe(button(OPEN));
    });

    it("says when GitHub can't be asked", async () => {
        api.startPullRequestSignIn.mockRejectedValue("GitHub could not be reached");
        signedOut();
        await showChange();
        await click(OPEN);

        await click(GO_ON);

        expect(status()).toMatch(/could not be reached/);
    });

    it.each([
        ["cancels", () => click(/Cancel/)],
        ["ticks other jobs", async () => view.querySelector("input")?.click()],
        ["copies the file instead", () => click(COPY)],
    ])("opens nothing when the user %s meanwhile", async (_case, leave) => {
        let finish: (end: SignInEnd) => void = () => {};
        api.finishPullRequestSignIn.mockReturnValue(new Promise((resolve) => (finish = resolve)));
        signedOut();
        await showChange();
        await click(OPEN);
        await click(GO_ON);

        await leave();
        finish("signed_in");
        await flush();

        expect(api.cancelPullRequestSignIn).toHaveBeenCalledOnce();
        expect(api.openPullRequest).not.toHaveBeenCalled();
        expect(text()).not.toContain("WORD-CODE");
    });
});

describe("when there is no pull request", () => {
    const refuse = (refusal: Partial<PullRequestRefusal>) =>
        api.openPullRequest.mockResolvedValue({
            refused: { reason: "failed", detail: null, leftBranch: null, ...refusal },
        });

    it("shows the change for the new file when the file changed on GitHub", async () => {
        signedIn();
        api.openPullRequest.mockResolvedValueOnce({ outdated: proposal("v2", "needs: [a, pick]") });
        await showChange();

        await click(OPEN);

        expect(status()).toMatch(/changed on GitHub.*Nothing was opened/);
        expect(view.querySelector("table")?.textContent).toContain("needs: [a, pick]");
        await click(OPEN);
        expect(api.openPullRequest).toHaveBeenLastCalledWith(expect.anything(), "v2");
    });

    it("asks for a new sign-in when GitHub took back the old one", async () => {
        signedIn();
        api.openPullRequest.mockResolvedValue("sign_in_needed");
        await showChange();

        await click(OPEN);

        expect(status()).toMatch(/sign in again/);
        expect(button(GO_ON)).toBeDefined();
    });

    it.each(["app_not_installed", "repository_not_selected"] as const)(
        "leads to GitHub when the App lacks access (%s)",
        async (reason) => {
            signedIn();
            refuse({ reason });
            await showChange();

            await click(OPEN);

            expect(status()).toMatch(/octo\/one/);
            await click(/Choose repositories on GitHub/);
            expect(api.openAccessPage).toHaveBeenCalledWith("chooseRepositories");
            expect(button(OPEN)).toBeDefined();
        },
    );

    it("passes on what GitHub said and names the branch that is left", async () => {
        signedIn();
        refuse({ reason: "pull_request_refused", detail: "No way.", leftBranch: "backyard/ci-1" });
        await showChange();

        await click(OPEN);

        expect(status()).toMatch(/No way\. The.*backyard\/ci-1/);
        expect(button(COPY)).toBeDefined();
    });

    it("says when the app itself failed", async () => {
        signedIn();
        api.openPullRequest.mockRejectedValue("the keychain didn't answer");
        await showChange();

        await click(OPEN);

        expect(status()).toMatch(/keychain didn't answer/);
    });

    it("names the earlier choice when other jobs were ticked in the meantime", async () => {
        let finish: (answer: PullRequestAnswer) => void = () => {};
        api.openPullRequest.mockReturnValue(new Promise((resolve) => (finish = resolve)));
        signedIn();
        await showChange();
        await click(OPEN);

        view.querySelector("input")?.click();
        finish({ opened: { number: 12, isNew: true } });
        await flush();

        expect(status()).toMatch(/#12.*jobs you ticked before/);
    });
});
