// @vitest-environment happy-dom
import { beforeEach, expect, it } from "vitest";
import { PullRequestSettings } from "../src/features/settings/pull-request-settings";
import { pullRequestApi } from "./support/pull-requests";

let api: ReturnType<typeof pullRequestApi>;
let card: HTMLElement;
let settings: PullRequestSettings;

beforeEach(() => {
    api = pullRequestApi();
    card = document.createElement("section");
    document.body.replaceChildren(card);
    settings = new PullRequestSettings(card, api);
});

const flush = () => new Promise((resolve) => setTimeout(resolve, 0));
const text = () => card.textContent ?? "";
async function click(label: RegExp) {
    const found = [...card.querySelectorAll("button")].find((b) => label.test(b.textContent ?? ""));
    if (!found) throw new Error(`no button ${label}`);
    found.focus();
    found.click();
    await flush();
}

it("stays hidden while Backyard has no GitHub App for pull requests", async () => {
    await settings.refresh();

    expect(card.hidden).toBe(true);
});

it("stays hidden when the app can't tell", async () => {
    api.pullRequestAccess.mockRejectedValue("no such command");

    await settings.refresh();

    expect(card.hidden).toBe(true);
});

it("says when nobody is signed in", async () => {
    api.pullRequestAccess.mockResolvedValue({ state: "signedOut" });

    await settings.refresh();

    expect(card.hidden).toBe(false);
    expect(text()).toMatch(/not signed in/);
});

it("doesn't claim that nobody is signed in when the keychain can't be read", async () => {
    api.pullRequestAccess.mockResolvedValue({ state: "unreadable", error: "it is locked" });

    await settings.refresh();

    expect(text()).toMatch(/it is locked/);
    expect(text()).not.toMatch(/not signed in/);
});

it("shows who is signed in, and signs out", async () => {
    api.pullRequestAccess.mockResolvedValue({ state: "signedIn", login: "octo" });
    await settings.refresh();
    expect(text()).toMatch(/Signed in as octo/);
    api.pullRequestAccess.mockResolvedValue({ state: "signedOut" });

    await click(/Sign out/);

    expect(api.signOutOfPullRequests).toHaveBeenCalledOnce();
    expect(text()).toMatch(/not signed in/);
    expect(card.querySelector("[role=status]")?.textContent).toMatch(/Signed out/);
    expect(document.activeElement?.tagName).toBe("H2");
});

it("says what to do when GitHub didn't hear of the sign-out", async () => {
    api.pullRequestAccess.mockResolvedValue({ state: "signedIn", login: null });
    api.signOutOfPullRequests.mockResolvedValue(false);
    await settings.refresh();

    await click(/Sign out/);

    expect(text()).toMatch(/GitHub couldn't be told.*Manage access on GitHub/);
    await click(/Manage access on GitHub/);
    expect(api.openAccessPage).toHaveBeenCalledWith("manageAccess");
});

it("says why signing out failed", async () => {
    api.pullRequestAccess.mockResolvedValue({ state: "signedIn", login: "octo" });
    api.signOutOfPullRequests.mockRejectedValue("the keychain is locked");
    await settings.refresh();

    await click(/Sign out/);

    expect(text()).toMatch(/keychain is locked/);
    expect(text()).toMatch(/Signed in as octo/);
});
