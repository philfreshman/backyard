// @vitest-environment happy-dom
import { beforeEach, describe, expect, it } from "vitest";
import type { SpaceItem, SpaceItemStays, SpaceUsage } from "../src/api";
import { SpaceLimitCard } from "../src/features/settings/space-limit";
import { itemName, staysText, unknownSizesText } from "../src/features/settings/space-limit-texts";
import { FakeSpaceLimit, GB, imageItem, usage } from "./support/space-limit";

const SMALL = String(20 * GB);
const LARGE = String(50 * GB);
const OLD = imageItem("ruby:4");
const USED = imageItem("node:lts", { size: 30 * GB, stays: { why: "usedByJob" } });

let space: FakeSpaceLimit;
let card: HTMLElement;
let settings: SpaceLimitCard;

beforeEach(async () => {
    space = new FakeSpaceLimit();
    card = document.createElement("section");
    document.body.replaceChildren(card);
    settings = new SpaceLimitCard(card, space.api);
    await settings.listen();
    await show();
});

const settle = () => new Promise((resolve) => setTimeout(resolve));
const select = () => card.querySelector("select")!;
const status = () => card.querySelector('[role="status"]')?.textContent;
const alert = () => card.querySelector('[role="alert"]:not([hidden])')?.textContent;
const question = () => card.querySelector<HTMLElement>(".space-question:not([hidden])");
const rowsIn = (node: ParentNode | null) =>
    [...(node?.querySelectorAll("li") ?? [])].map((row) =>
        [...row.children].map(({ textContent }) => textContent),
    );
const button = (name: string) =>
    [...card.querySelectorAll("button")].find(({ textContent }) => textContent === name);

async function show(change: Partial<FakeSpaceLimit["limit"]> = {}) {
    space.limit = { ...space.limit, ...change };
    settings.setShown(true);
    await settle();
}

async function choose(maximum: string) {
    select().value = maximum;
    select().dispatchEvent(new Event("change"));
    await settle();
}

async function click(name: string) {
    button(name)!.click();
    await settle();
}

/** The user chooses a maximum, and the app answers what goes. */
async function isAsked(answer: Partial<SpaceUsage>) {
    space.api.previewMaxSpace.mockResolvedValueOnce(usage(answer));
    await choose(SMALL);
}

describe("the maximum for images and caches", () => {
    it("shows what is used, and promises nothing without a limit", async () => {
        expect([...select().options].map(({ text }) => text)).toEqual([
            "No limit",
            "20 GB",
            "50 GB",
        ]);
        expect(select().value).toBe("");
        expect(status()).toBe("Backyard's images and caches take up to 45.0 GB.");
        expect(rowsIn(card)).toEqual([]);
        // The app can't keep what it doesn't know of yet.
        expect(card.textContent).toContain("A later job downloads again what it then misses.");
        expect(card.textContent).toContain("Your own images don't count, and they stay.");
    });

    it("shows what goes first as soon as there is too much", async () => {
        await show({ maximum: 50 * GB });

        expect(select().value).toBe(LARGE);
        expect(card.textContent).toContain("This goes first as soon as there is too much:");
        expect(rowsIn(card)).toEqual([["ruby:4", "10.0 GB"]]);
    });

    it("says in which order things go, and why the maximum can't be met", async () => {
        const next = usage({ goes: [OLD, imageItem("go:1")], firstInLine: null, stays: [USED] });

        await show({ maximum: 20 * GB, isStarting: true, usage: next });

        expect(card.textContent).toContain("doesn't remove anything for this yet");
        expect(card.textContent).toContain("The maximum can't be met");
        expect(rowsIn(card)).toEqual([
            ["ruby:4", "10.0 GB"],
            ["go:1", "10.0 GB"],
            ["node:lts: a job is using it", "30.0 GB"],
        ]);
    });

    it("says how many sizes are unknown, and what went wrong the last time", async () => {
        await show({ usage: usage({ unknownSizes: 2 }), problem: "server error" });

        expect(status()).toContain("The size of 2 caches is unknown. They don't count and stay.");
        expect(card.textContent).toContain("something went wrong: server error");
    });

    it("says why nobody knows what is used", async () => {
        await show({ usage: null, problem: "no engine is running" });

        expect(status()).toBe("Could not measure the space: no engine is running");
    });

    it("shows a saved maximum that isn't on offer", async () => {
        await show({ maximum: 75 * GB });

        expect(select().selectedOptions[0]?.text).toBe("75 GB");
    });

    it("sets a maximum only after the user saw what goes", async () => {
        await isAsked({ goes: [OLD], firstInLine: null, leavesNoImage: true });

        expect(space.api.previewMaxSpace).toHaveBeenCalledWith(20 * GB);
        expect(rowsIn(question())).toEqual([["ruby:4", "10.0 GB"]]);
        expect(question()?.textContent).toContain("without asking again, to stay below 20 GB");
        expect(question()?.textContent).toContain("the next job has to download its image again");
        expect(document.activeElement).toBe(button("Leave it as it is"));
        expect(space.api.setMaxSpace).not.toHaveBeenCalled();

        await click("Set this maximum");

        expect(space.api.setMaxSpace).toHaveBeenCalledExactlyOnceWith(20 * GB, [OLD.key]);
        expect(question()).toBeNull();
        expect(select().value).toBe(SMALL);
        expect(document.activeElement).toBe(select());
    });

    it("also asks when nothing has to go now", async () => {
        await isAsked({});

        expect(question()?.textContent).toContain("Nothing has to go now.");
        expect(rowsIn(question())).toEqual([["ruby:4", "10.0 GB"]]);
        expect(question()?.textContent).toContain("What the last job used can go too");
    });

    it("doesn't say that nothing has to go if too much has to stay", async () => {
        await isAsked({ goes: [], firstInLine: null, stays: [USED] });

        expect(question()?.textContent).toContain("The maximum can't be met");
        expect(question()?.textContent).not.toContain("Nothing has to go");
    });

    it("saves nothing if the user changes their mind", async () => {
        await isAsked({ goes: [OLD] });

        await click("Leave it as it is");

        expect(space.api.setMaxSpace).not.toHaveBeenCalled();
        expect(question()).toBeNull();
        expect(select().value).toBe("");
        expect(document.activeElement).toBe(select());
    });

    it("closes the question when the saved maximum is chosen again", async () => {
        await isAsked({ goes: [OLD] });

        await choose("");

        expect(question()).toBeNull();
        expect(space.api.setMaxSpace).not.toHaveBeenCalled();
    });

    it("takes the limit away without a question", async () => {
        await show({ maximum: 20 * GB });

        await choose("");

        expect(space.api.previewMaxSpace).not.toHaveBeenCalled();
        expect(space.api.setMaxSpace).toHaveBeenCalledExactlyOnceWith(null, []);
        expect(select().value).toBe("");
    });

    it("asks again if something else would go by now", async () => {
        const other = imageItem("go:1");
        await isAsked({ goes: [OLD], firstInLine: null });
        const changed = usage({ goes: [OLD, other], firstInLine: null });
        space.api.setMaxSpace.mockResolvedValueOnce(changed);

        await click("Set this maximum");

        expect(question()?.textContent).toContain("nothing is saved yet");
        expect(rowsIn(question())).toHaveLength(2);
        await click("Set this maximum");
        const keys = [OLD.key, other.key];
        expect(space.api.setMaxSpace).toHaveBeenLastCalledWith(20 * GB, keys);
        expect(question()).toBeNull();
    });

    it("ignores the answer to an earlier choice", async () => {
        let answer = (_usage: SpaceUsage) => {};
        const late = new Promise<SpaceUsage>((resolve) => {
            answer = resolve;
        });
        space.api.previewMaxSpace.mockReturnValueOnce(late);
        await choose(SMALL);
        await choose(LARGE);

        answer(usage({ goes: [OLD] }));
        await settle();

        expect(question()?.textContent).toContain("below 50 GB");
        expect(select().value).toBe(LARGE);
    });

    it("ignores the error of an earlier choice", async () => {
        let fail = (_error: string) => {};
        const late = new Promise<SpaceUsage>((_, reject) => {
            fail = reject;
        });
        space.api.previewMaxSpace.mockReturnValueOnce(late);
        await choose(SMALL);
        await choose(LARGE);

        fail("no engine is running");
        await settle();

        expect(alert()).toBeUndefined();
        expect(question()?.textContent).toContain("below 50 GB");
        expect(select().value).toBe(LARGE);
    });

    describe("while an earlier maximum is being saved", () => {
        let saved: (toConfirm: SpaceUsage | null) => void;
        let isRefused: (error: string) => void;

        beforeEach(async () => {
            await isAsked({ goes: [OLD] });
            const late = new Promise<SpaceUsage | null>((resolve, reject) => {
                saved = resolve;
                isRefused = reject;
            });
            space.api.setMaxSpace.mockReturnValueOnce(late);
            await click("Set this maximum");
            await choose(LARGE);
        });

        it.each<[string, () => void]>([
            ["it is saved", () => saved(null)],
            ["something else would go", () => saved(usage({ goes: [OLD] }))],
            ["it could not be saved", () => isRefused("disk full")],
        ])("keeps asking about the later choice: %s", async (_, answers) => {
            answers();
            await settle();

            expect(alert()).toBeUndefined();
            expect(question()?.textContent).toContain("below 50 GB");
            expect(select().value).toBe(LARGE);
        });
    });

    it("goes back to the saved maximum if nobody knows what would go", async () => {
        space.api.previewMaxSpace.mockRejectedValueOnce("no engine is running");

        await choose(SMALL);

        expect(alert()).toBe("no engine is running");
        expect(question()).toBeNull();
        expect(select().value).toBe("");
    });

    it("says why a maximum could not be saved", async () => {
        await isAsked({ goes: [OLD] });
        space.api.setMaxSpace.mockRejectedValueOnce("disk full");

        await click("Set this maximum");

        expect(alert()).toBe("disk full");
        expect(select().value).toBe("");
    });

    it.each(["images", "caches"] as const)("looks again when %s changed", async (what) => {
        space.limit = { ...space.limit, usage: usage({ used: 12 * GB }) };

        space.tellChangeOf(what);
        await settle();

        expect(status()).toBe("Backyard's images and caches take up to 12.0 GB.");
    });

    it("keeps an open question when something changed", async () => {
        await isAsked({ goes: [OLD] });

        space.tellChangeOf("images");
        await settle();

        expect(rowsIn(question())).toHaveLength(2);
        expect(select().value).toBe(SMALL);
    });

    it("asks the engine nothing while another page is open", async () => {
        await isAsked({ goes: [OLD] });
        settings.setShown(false);
        space.api.spaceLimit.mockClear();

        space.tellChangeOf("images");
        await settle();

        expect(space.api.spaceLimit).not.toHaveBeenCalled();
        expect(question()).toBeNull();
    });
});

describe("the texts about space", () => {
    it.each<[SpaceItem["content"], string]>([
        [{ kind: "image", names: ["node:lts", "node:24"] }, "node:lts, node:24"],
        [{ kind: "oldImage", name: "node:lts" }, "Old version of node:lts"],
        [{ kind: "cache", repository: "octo/one", cache: "tools" }, "Tool cache of octo/one"],
        [{ kind: "cache", repository: "octo/one", cache: "packages" }, "Package cache of octo/one"],
        [{ kind: "cache", repository: "octo/one", cache: "workspace" }, "Git cache of octo/one"],
        [{ kind: "runners" }, "Downloaded versions of the runner"],
    ])("name %o", (content, name) => {
        expect(itemName({ ...OLD, content })).toBe(name);
    });

    it.each<[SpaceItemStays, string]>([
        [{ why: "neededSoon" }, "an approved run or the check of an image needs it"],
        [{ why: "downloading" }, "it is being downloaded or updated"],
        [{ why: "usedByContainer", container: "db" }, "the container db is using it"],
        [{ why: "usedByContainer", container: null }, "a container is using it"],
        [
            { why: "keptByEngine" },
            "the engine keeps it, because it has another name or another image is built on it",
        ],
        [{ why: "failed" }, "it could not be removed"],
    ])("say why something stays: %o", (stays, text) => {
        expect(staysText(stays)).toBe(text);
    });

    it("count the unknown sizes", () => {
        expect(unknownSizesText(1)).toContain("1 cache is unknown. It doesn't count and stays.");
    });
});
