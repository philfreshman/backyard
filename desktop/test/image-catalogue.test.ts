// @vitest-environment happy-dom
import { beforeEach, describe, expect, it } from "vitest";
import type { ImageUpdate, TightDownload } from "../src/api";
import { mountCatalogue } from "../src/features/settings/image-catalogue";
import type { ImageList } from "../src/features/settings/image-updates";
import { ADDED_IMAGE, FakeImages } from "./support/images";
import { GB } from "./support/space-limit";

let api: FakeImages;
let root: HTMLElement;
let refresh: () => void;
let showUpdates: (updates: ImageUpdate[]) => void;
let maximumChanged: ImageList["maximumChanged"];

const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

beforeEach(async () => {
    api = new FakeImages();
    document.body.innerHTML = "";
    root = document.createElement("div");
    document.body.append(root);
    ({ refresh, showUpdates, maximumChanged } = mountCatalogue(root, api));
});

const start = () => {
    refresh();
    return flush();
};

/** What a row shows, and what its button does. */
function row(reference: string) {
    const node = root.querySelector<HTMLElement>(`[data-catalogue-image="${reference}"]`);
    if (!node) throw new Error(`no row for ${reference}`);
    const button = node.querySelector("button");
    const bar = node.querySelector("progress");
    if (!button || !bar) throw new Error("the row is incomplete");
    return {
        node,
        button,
        bar,
        state: node.querySelector(".hint")?.textContent,
        error: node.querySelector("[role=alert]")?.textContent,
    };
}

const removeButton = (reference: string) =>
    [...row(reference).node.querySelectorAll("button")].find(
        ({ textContent }) => textContent === "Remove from list",
    );

const problem = () => root.querySelector<HTMLElement>(":scope > [role=alert]");

describe("the images that Backyard offers", () => {
    it("marks those that have a newer version", async () => {
        const own = "ghcr.io/catthehacker/ubuntu:act-24.04";
        // The update of an image that is the user's would be none of the app's business.
        const updateOf = (reference: string, state: ImageUpdate["state"]) => ({
            id: "sha256:a",
            reference,
            state,
        });
        await start();

        showUpdates([updateOf("rust:1", "available"), updateOf(own, "available")]);
        expect(row(own).state).toBe("Ready to use · Update available");
        expect(row("rust:1").state).not.toContain("Update");
        expect(row("python:3").state).not.toContain("Update");

        // The list of downloaded images says so.
        showUpdates([updateOf(own, "unknown")]);
        expect(row(own).state).toBe("Ready to use");
    });

    it("lists each with its state, and the size before a download", async () => {
        await start();

        expect(root.querySelectorAll("li")).toHaveLength(3);
        expect(row("python:3").state).toBe("Not downloaded · about 410 MB");
        expect(row("python:3").button.textContent).toBe("Download");
        expect(row("python:3").button.getAttribute("aria-label")).toBe("Download Python");
        const own = row("ghcr.io/catthehacker/ubuntu:act-24.04");
        expect(own.state).toBe("Ready to use");
        expect(own.button.hidden).toBe(true);
    });

    it("says that an image of the user is theirs", async () => {
        await start();

        expect(row("rust:1").state).toBe("Ready to use · yours, so Backyard never removes it");
        expect(row("rust:1").button.hidden).toBe(true);
    });

    it("downloads an image and shows how far it is", async () => {
        await start();
        const { node, button } = row("python:3");
        button.focus();

        button.click();
        button.click();
        await flush();
        expect(api.downloadImage).toHaveBeenCalledExactlyOnceWith("python:3");
        expect(row("python:3").state).toBe("Downloading · about 410 MB");
        api.progress();
        await flush();

        expect(row("python:3").state).toBe("Downloading · 100 MB of about 410 MB");
        expect(row("python:3").bar.hidden).toBe(false);
        expect(row("python:3").bar.value).toBe(100_000_000);
        expect(row("python:3").bar.getAttribute("aria-label")).toBe("Download of Python");
        expect(document.activeElement).toBe(button);

        // The engine has some of the layers from another image.
        const known = { received: 110_000_000, total: 174_600_000, isEstimate: false };
        api.progress({ progress: { name: "downloading", ...known } });
        await flush();
        expect(row("python:3").state).toBe("Downloading · 110 MB of 175 MB");

        api.progress({ progress: { name: "unpacking" } });
        await flush();
        expect(row("python:3").state).toBe("Downloading · unpacking");
        expect(row("python:3").bar.hasAttribute("value")).toBe(false);

        api.pulls.running = [];
        api.setPresence("python:3", "own");
        api.endDownload();
        await flush();
        expect(row("python:3").state).toBe("Ready to use");
        expect(row("python:3").bar.hidden).toBe(true);
        expect(document.activeElement, "the button is gone").toBe(node);
    });

    describe("which may not fit below the maximum", () => {
        const question = () =>
            row("python:3").node.querySelector<HTMLElement>(".tight-download:not([hidden])");
        const answer = (text: string) =>
            [...(question()?.querySelectorAll("button") ?? [])].find(
                (button) => button.textContent === text,
            );

        beforeEach(async () => {
            api.tight = {
                used: 45_000_000_000,
                estimate: 1_634_400_000,
                maximum: 20_000_000_000,
            };
            await start();
            row("python:3").button.focus();
            row("python:3").button.click();
            await flush();
        });

        it("asks before the download, with an estimate", async () => {
            expect(api.tightDownload).toHaveBeenCalledExactlyOnceWith(["python:3"]);
            expect(question()?.textContent).toContain("counts 45.0 GB");
            expect(question()?.textContent).toContain("your maximum is 20 GB");
            expect(question()?.textContent).toContain("By an estimate");
            expect(question()?.textContent).toContain("about 1.6 GB once it is unpacked");
            // Whatever its size: everything else can have to stay.
            expect(question()?.textContent).toContain(
                "This image can go too, for example if everything else has to stay.",
            );
            expect(row("python:3").state).toBe("Not downloaded · about 410 MB");
            expect(document.activeElement).toBe(answer("Don't download"));
            expect(api.downloadImage).not.toHaveBeenCalled();
        });

        it("goes on if the user wants to", async () => {
            answer("Download anyway")?.click();
            await flush();

            expect(api.downloadImage).toHaveBeenCalledExactlyOnceWith("python:3");
            expect(question()).toBeNull();
            expect(row("python:3").state).toBe("Downloading · about 410 MB");
            expect(document.activeElement).toBe(row("python:3").button);
        });

        it("downloads nothing if the user doesn't", async () => {
            answer("Don't download")?.click();
            await flush();

            expect(api.downloadImage).not.toHaveBeenCalled();
            expect(question()).toBeNull();
            expect(document.activeElement).toBe(row("python:3").button);
        });

        it("asks no more once somebody else downloads the image", async () => {
            api.progress({ pulledFor: "job" });
            await flush();

            expect(question()).toBeNull();
        });

        it("keeps asking while other images change", async () => {
            api.setPresence("ruby:4", "own");
            await start();

            expect(question()).not.toBeNull();
        });

        it("asks once more, with new numbers, if the user presses the button again", async () => {
            row("python:3").button.click();
            expect(question()).toBeNull();
            await flush();
            expect(api.tightDownload).toHaveBeenCalledTimes(2);

            answer("Download anyway")?.click();
            await flush();

            expect(api.downloadImage).toHaveBeenCalledExactlyOnceWith("python:3");
        });

        it("asks no more once the maximum is another one", () => {
            maximumChanged();

            expect(question()).toBeNull();
        });

        it("asks no more once another engine is in use", async () => {
            api.catalogue.engine = "docker-desktop";
            await start();

            expect(row("python:3").state).toContain("Not downloaded");
            expect(question()).toBeNull();
        });
    });

    describe("while the app still looks whether an image fits", () => {
        const TIGHT = { used: 45 * GB, estimate: 2 * GB, maximum: 20 * GB };
        let answer: (tight: TightDownload | null) => void;

        beforeEach(async () => {
            await start();
            const late = new Promise<TightDownload | null>((resolve) => (answer = resolve));
            api.tightDownload.mockReturnValueOnce(late);
            row("python:3").button.click();
        });

        const isDownloadedByJob = () => api.progress({ pulledFor: "job" });
        const isThere = () => {
            api.setPresence("python:3", "own");
            refresh();
        };
        const isOnOtherEngine = () => {
            api.catalogue.engine = "docker-desktop";
            refresh();
        };

        it.each([
            ["a job downloads it", isDownloadedByJob, TIGHT],
            ["it is there", isThere, TIGHT],
            ["another engine is in use", isOnOtherEngine, TIGHT],
            ["another engine is in use, although it fits", isOnOtherEngine, null],
        ])("neither asks nor downloads once %s", async (_, happens, tight) => {
            happens();
            await flush();
            answer(tight);
            await flush();

            expect(row("python:3").node.querySelector(".tight-download:not([hidden])")).toBeNull();
            expect(api.downloadImage).not.toHaveBeenCalled();
        });

        it("looks again if the maximum changes meanwhile", async () => {
            api.tight = { ...TIGHT, maximum: 50 * GB };
            maximumChanged();
            answer(TIGHT);
            await flush();

            expect(row("python:3").node.textContent).toContain("your maximum is 50 GB");
        });

        it("leaves the focus where the user went meanwhile", async () => {
            const elsewhere = document.createElement("input");
            document.body.append(elsewhere);
            elsewhere.focus();

            answer(TIGHT);
            await flush();

            expect(row("python:3").node.textContent).toContain("your maximum is 20 GB");
            expect(document.activeElement).toBe(elsewhere);
        });

        it("asks only once if the user presses the button again", async () => {
            row("python:3").button.click();
            answer(null);
            await flush();

            expect(api.tightDownload).toHaveBeenCalledOnce();
            expect(api.downloadImage).toHaveBeenCalledOnce();
        });

        it("says why a download can't begin if no engine answers any more", async () => {
            api.catalogue = { ...api.catalogue, engine: null, problem: "not running" };
            refresh();
            await flush();

            answer(null);
            await flush();

            expect(api.downloadImage).toHaveBeenCalledExactlyOnceWith("python:3");
        });
    });

    it("downloads without a question if nobody knows whether it fits", async () => {
        api.tightDownload.mockRejectedValueOnce("no answer");
        await start();

        row("python:3").button.click();
        await flush();

        expect(api.downloadImage).toHaveBeenCalledExactlyOnceWith("python:3");
    });

    it("cancels a download, which can then be started again", async () => {
        await start();
        row("python:3").button.click();
        await flush();
        api.progress({ id: 7 });
        await flush();

        const { button } = row("python:3");
        expect(button.textContent).toBe("Cancel");
        expect(button.getAttribute("aria-label")).toBe("Cancel the download of Python");
        button.focus();
        button.click();
        expect(api.cancelImageDownload).toHaveBeenCalledExactlyOnceWith(7);
        api.pulls.running = [];
        api.endDownload();
        await flush();

        expect(row("python:3").state).toBe("Not downloaded · about 410 MB");
        expect(row("python:3").error).toBe("");
        expect(document.activeElement).toBe(button);
        button.click();
        await flush();
        expect(api.downloadImage).toHaveBeenCalledTimes(2);
    });

    it("shows why a download failed until the next try", async () => {
        await start();
        row("python:3").button.click();
        await flush();
        api.pulls.failures = [
            { engine: "orbstack", reference: "python:3", error: "no space left on device" },
            { engine: "colima", reference: "rust:1", error: "of another engine" },
        ];
        api.endDownload();
        await flush();

        expect(row("python:3").error).toBe("The download failed: no space left on device");
        expect(row("rust:1").error).toBe("");

        row("python:3").button.click();
        expect(row("python:3").error).toBe("");
    });

    it("drops an old failure once the image is there", async () => {
        await start();
        api.pulls.failures = [
            { engine: "orbstack", reference: "python:3", error: "no space left on device" },
        ];
        await start();
        expect(row("python:3").error).toBe("The download failed: no space left on device");

        // The user got it in a terminal.
        api.setPresence("python:3", "foreign");
        await start();

        expect(row("python:3").error).toBe("");
    });

    it("says so if a download can't even begin", async () => {
        await start();
        row("python:3").button.click();
        await flush();
        api.endDownload("no container engine found");
        await flush();

        expect(row("python:3").error).toBe("The download failed: no container engine found");
        expect(row("python:3").button.getAttribute("aria-disabled")).toBe("false");

        // That says nothing about another engine.
        api.catalogue.engine = "colima";
        await start();
        expect(row("python:3").error).toBe("");
    });

    it("shows downloads that the user did not start without a way to cancel them", async () => {
        await start();

        api.progress({ pulledFor: "job" });
        await flush();
        expect(row("python:3").state).toBe("Downloading for a job · 100 MB of about 410 MB");
        expect(row("python:3").button.hidden).toBe(true);

        api.progress({ pulledFor: "guide" });
        await flush();
        expect(row("python:3").state).toMatch(/^Downloading for the setup guide/);

        api.progress({ pulledFor: "night" });
        await flush();
        expect(row("python:3").state).toMatch(/^Downloading the nightly update/);
        expect(row("python:3").button.hidden).toBe(true);

        // The user's own download of the same image can still be cancelled.
        api.progress({ id: 2, pulledFor: "user" });
        await flush();
        row("python:3").button.click();
        expect(api.cancelImageDownload).toHaveBeenCalledExactlyOnceWith(2);
    });

    it("leaves out a download on another engine", async () => {
        await start();
        row("python:3").button.click();
        await flush();

        api.progress({ engine: "colima" });
        await flush();

        // This engine needs the image as well.
        expect(row("python:3").state).toBe("Not downloaded · about 410 MB");
        expect(row("python:3").button.getAttribute("aria-disabled")).toBe("false");
    });

    it("asks the engine only when a download is over", async () => {
        await start();
        expect(api.imageCatalogue).toHaveBeenCalledTimes(1);

        api.progress();
        await flush();
        api.progress({ progress: { name: "unpacking" } });
        await flush();
        expect(api.imageCatalogue).toHaveBeenCalledTimes(1);

        // Another download gets further before the end of this one is announced.
        api.pulls.running = [];
        api.setPresence("python:3", "own");
        api.progress({ id: 2, reference: "node:lts" });
        await flush();
        expect(row("python:3").state).toBe("Ready to use");
    });

    it("lists the images without an engine, but promises nothing", async () => {
        api.catalogue.problem = "no container engine found";
        api.catalogue.engine = null;
        api.catalogue.images = api.catalogue.images.map((image) => ({
            ...image,
            presence: "unknown",
        }));
        await start();

        expect(problem()?.hidden).toBe(false);
        expect(problem()?.textContent).toBe(
            "No container engine answers: no container engine found",
        );
        const { button, state } = row("python:3");
        expect(state).toBe("Download of about 410 MB");
        expect(button.getAttribute("aria-disabled")).toBe("true");
        button.click();
        expect(api.downloadImage).not.toHaveBeenCalled();

        api.catalogue = new FakeImages().catalogue;
        await start();
        expect(problem()?.hidden).toBe(true);
        expect(row("python:3").state).toBe("Not downloaded · about 410 MB");
    });

    it("does not let an old answer win over a new one", async () => {
        let answer = (_: typeof api.catalogue) => {};
        api.imageCatalogue.mockImplementationOnce(
            () => new Promise((resolve) => (answer = resolve)),
        );
        await start();
        // The user switches the engine while the first one still hasn't answered.
        const old = structuredClone(api.catalogue);
        api.setPresence("python:3", "foreign");
        await start();
        expect(api.imageCatalogue).toHaveBeenCalledTimes(1);

        let answerNew = () => {};
        api.imageCatalogue.mockImplementationOnce(
            () => new Promise((resolve) => (answerNew = () => resolve(api.catalogue))),
        );
        answer(old);
        await flush();
        expect(root.querySelectorAll("li"), "the images of the first engine").toHaveLength(0);

        answerNew();
        await flush();
        expect(row("python:3").state).toMatch(/^Ready to use/);
    });

    it("lists an added image by its name, without a size that nobody knows", async () => {
        api.catalogue.images.push({ ...ADDED_IMAGE, presence: "missing" });
        await start();

        const added = row("octo/ci:1");
        expect(added.node.querySelector(".catalogue-title")?.textContent).toBe("octo/ci:1");
        expect(added.node.querySelector("code")?.hidden).toBe(true);
        expect(added.state).toBe("Not downloaded");
        expect(added.button.getAttribute("aria-label")).toBe("Download octo/ci:1");
        expect(removeButton("octo/ci:1")?.hidden).toBe(false);
        expect(removeButton("python:3")?.hidden).toBe(true);

        added.button.click();
        expect(row("octo/ci:1").state).toBe("Downloading");
        await flush();
        const progress = { name: "downloading", received: 5_000_000, total: 9_000_000 } as const;
        api.progress({ reference: "octo/ci:1", progress: { ...progress, isEstimate: true } });
        await flush();
        expect(row("octo/ci:1").state).toBe("Downloading · 5 MB so far");
        expect(row("octo/ci:1").bar.hasAttribute("value")).toBe(false);
        // Its row has the button that cancels the download.
        expect(removeButton("octo/ci:1")?.hidden).toBe(true);

        api.catalogue.problem = "no container engine found";
        api.setPresence("octo/ci:1", "unknown");
        api.pulls.running = [];
        api.endDownload();
        await flush();
        expect(row("octo/ci:1").state).toBe("Added by you");
    });

    it("removes an added image from the list", async () => {
        api.catalogue.images.push(ADDED_IMAGE);
        await start();
        expect(row("octo/ci:1").state).toBe("Ready to use");
        const button = removeButton("octo/ci:1");
        expect(button?.getAttribute("aria-label")).toBe("Remove octo/ci:1 from the list");

        api.removeAddedImage.mockRejectedValueOnce("the disk is full");
        button?.focus();
        button?.click();
        await flush();
        expect(problem()?.textContent).toBe(
            "Could not remove octo/ci:1 from the list: the disk is full",
        );

        button?.click();
        await flush();
        expect(api.removeAddedImage).toHaveBeenLastCalledWith("octo/ci:1");
        expect(root.querySelectorAll("li")).toHaveLength(3);
        expect(document.activeElement).toBe(root.querySelector("ul"));
        expect(problem()?.hidden).toBe(true);
    });

    it("explains when the images can't be read, and tries again", async () => {
        api.imageCatalogue.mockRejectedValueOnce("broken");
        await start();
        expect(problem()?.textContent).toBe("Could not read the images: broken");

        api.progress();
        await flush();
        expect(problem()?.hidden).toBe(true);
        expect(row("python:3").state).toMatch(/^Downloading/);
    });
});
