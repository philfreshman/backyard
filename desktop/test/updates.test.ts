// @vitest-environment happy-dom
import { beforeEach, describe, expect, it } from "vitest";
import { UpdateSettings } from "../src/features/updates/updates";
import { FakeUpdates, offer, upToDate } from "./support/updates";

let updates: FakeUpdates;
let card: HTMLElement;
let settings: UpdateSettings;

beforeEach(() => {
    updates = new FakeUpdates();
    card = document.createElement("section");
    document.body.replaceChildren(card);
    settings = new UpdateSettings(card, updates.api);
    settings.show(upToDate);
});

const flush = () => new Promise((resolve) => setTimeout(resolve, 0));
const visible = <T extends HTMLElement>(selector: string) =>
    [...card.querySelectorAll<T>(selector)].filter((node) => !node.closest("[hidden]"));
const text = () => visible("p, h2, h3, div:not(:has(*))").map((node) => node.textContent);
const says = () => text().join("\n");
const buttons = () => visible("button").map((button) => button.textContent);
const button = (label: string) => {
    const found = visible("button").find((candidate) => candidate.textContent === label);
    if (!found) throw new Error(`no button "${label}" in ${buttons().join(", ")}`);
    return found;
};
const automatic = () => visible<HTMLInputElement>("input[type=checkbox]")[0];
const show = (change: Partial<typeof upToDate>) => settings.show({ ...upToDate, ...change });

describe("the update settings", () => {
    it("say which version runs, and that it is the newest", () => {
        expect(says()).toMatch(/0\.1\.0/);
        expect(says()).toMatch(/newest version/);
        expect(buttons()).toEqual(["Check now"]);
    });

    it("say that the app was just updated", () => {
        show({ currentVersion: "0.2.0", updated: true });

        expect(says()).toMatch(/was updated to 0\.2\.0/);
    });

    it("say why updates are off, and where new versions are", () => {
        show({ phase: { state: "off", reason: "noKey" } });

        expect(says()).toMatch(/can't update itself yet/);
        expect(automatic()).toBeUndefined();
        expect(buttons()).toEqual(["Open downloads on GitHub"]);

        show({ phase: { state: "off", reason: "notInstalled" } });
        expect(says()).toMatch(/build folder/);
    });

    it("offer a new version, with what changed as plain text", () => {
        show({
            automatic: false,
            phase: { state: "available", place: "replaceable" },
            offer: { version: "0.2.0", notes: "- <img src=x> <b>Faster</b>\n- Fixes" },
        });

        expect(says()).toMatch(/Backyard 0\.2\.0 is available/);
        expect(says()).toContain("- <img src=x> <b>Faster</b>\n- Fixes");
        expect(card.querySelector("img, b")).toBeNull();

        button("Update now").click();
        expect(updates.api.installUpdate).toHaveBeenCalledOnce();
    });

    it("say when the system will ask for a password", () => {
        show({ phase: { state: "available", place: "needsPermission" }, offer });

        expect(says()).toMatch(/administrator's password/);
        expect(buttons()).toContain("Update now");
    });

    it("say what to do when the app can't be replaced where it is", () => {
        show({ phase: { state: "available", place: "readOnly" }, offer });

        expect(says()).toMatch(/move it to the Applications folder/);
        expect(buttons()).toEqual(["Check now", "Open downloads on GitHub"]);
    });

    it("say how to install a new version by hand where the app can't do it", () => {
        show({ phase: { state: "available", place: "byHand" }, offer });

        expect(says()).toMatch(/can't replace itself/);
        expect(says()).toMatch(/install it like the first time/);
        expect(buttons()).toEqual(["Check now", "Open downloads on GitHub"]);
    });

    it("don't offer automatic updates where the app can't install them", () => {
        show({ byHand: true });
        expect(automatic()).toBeUndefined();

        show({ byHand: false });
        expect(automatic()?.checked).toBe(true);
    });

    it("say what a downloaded update waits for, and let the user hurry", () => {
        show({ phase: { state: "waiting", oldWorker: false }, offer });

        expect(says()).toMatch(/no job is running/);
        expect(buttons()).toEqual(["Update now"]);
    });

    it("say that an old server can't hold back new runs", () => {
        show({ phase: { state: "waiting", oldWorker: true }, offer });
        expect(says()).toMatch(/can't hold back new runs/);
        expect(buttons()).toEqual([]);

        show({ automatic: false, phase: { state: "waiting", oldWorker: true }, offer });
        button("Not now").click();
        expect(updates.api.keepTakingRuns).toHaveBeenCalledOnce();
    });

    it("say what the app finishes first, and let the user take jobs again", () => {
        const finishing = (jobs: number, openRuns: number | null) => {
            show({ phase: { state: "finishing", jobs, openRuns }, offer });
            return says();
        };

        expect(finishing(1, 1)).toMatch(/Waiting for 1 job /);
        expect(finishing(2, null)).toMatch(/Waiting for 2 jobs /);
        expect(finishing(0, 1)).toMatch(/Waiting for 1 run /);
        expect(finishing(0, null)).toMatch(/New runs go to GitHub/);

        button("Keep taking jobs").click();
        expect(updates.api.keepTakingRuns).toHaveBeenCalledOnce();
    });

    it("offer nothing to click while the app is being replaced", () => {
        show({ phase: { state: "installing" }, offer });

        expect(says()).toMatch(/restarts in a moment/);
        expect(buttons()).toEqual([]);
    });

    it("explain what went wrong", () => {
        const available = { phase: { state: "available", place: "replaceable" }, offer } as const;

        show({ phase: { state: "notChecked" }, problem: { kind: "check", detail: "no network" } });
        expect(says()).toMatch(/couldn't look for a new version: no network/);

        show({ ...available, problem: { kind: "download", detail: "it broke off" } });
        expect(says()).toMatch(/it broke off/);
        expect(buttons()).toContain("Try again");

        show({ ...available, problem: { kind: "install", detail: "disk full" } });
        expect(says()).toMatch(/disk full/);
        expect(buttons()).toContain("Open downloads on GitHub");

        show({ ...available, problem: { kind: "notStarted", detail: "0.2.0" } });
        expect(says()).toMatch(/0\.2\.0 didn't finish/);
    });

    it("don't send the user to the download that was refused", () => {
        show({
            phase: { state: "available", place: "replaceable" },
            offer,
            problem: { kind: "refused", detail: "bad signature" },
        });

        expect(says()).toMatch(/isn't what the Backyard project signed/);
        expect(says()).toMatch(/Nothing was installed/);
        expect(buttons()).toEqual(["Try again", "Check now"]);
    });

    it("switch automatic updates", async () => {
        expect(automatic()?.checked).toBe(true);

        automatic()?.click();
        await flush();

        expect(updates.api.setAutomaticUpdates).toHaveBeenCalledExactlyOnceWith(false);
        expect(automatic()?.checked).toBe(false);
    });

    it("go back to what is saved when the choice can't be saved", async () => {
        updates.api.setAutomaticUpdates.mockRejectedValue("disk full");

        automatic()?.click();
        await flush();

        expect(automatic()?.checked).toBe(true);
        expect(says()).toMatch(/disk full/);
    });

    it("say so when a click has no effect", async () => {
        updates.api.checkForUpdates.mockRejectedValue("no such command");

        button("Check now").click();
        await flush();

        expect(says()).toMatch(/no such command/);
    });

    it("keep the keyboard focus when the button that had it goes away", () => {
        show({ phase: { state: "finishing", jobs: 1, openRuns: 1 }, offer });
        button("Keep taking jobs").focus();

        show({ phase: { state: "installing" }, offer });

        expect(document.activeElement).toBe(card.querySelector("h2"));
    });

    it("say it to screen readers without repeating what didn't change", () => {
        const status = card.querySelector('[role="status"]');
        const before = status?.firstChild;

        show({ automatic: false });

        expect(status?.textContent).toMatch(/newest version/);
        expect(status?.firstChild).toBe(before);
    });
});
