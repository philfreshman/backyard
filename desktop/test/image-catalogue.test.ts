// @vitest-environment happy-dom
import { beforeEach, describe, expect, it } from "vitest";
import { mountCatalogue } from "../src/features/settings/image-catalogue";
import { FakeImages } from "./support/images";

let api: FakeImages;
let root: HTMLElement;
let refresh: () => void;

const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

beforeEach(async () => {
    api = new FakeImages();
    document.body.innerHTML = "";
    root = document.createElement("div");
    document.body.append(root);
    refresh = mountCatalogue(root, api);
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

const problem = () => root.querySelector<HTMLElement>(":scope > [role=alert]");

describe("the images that Backyard offers", () => {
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

    it("cancels a download, which can then be started again", async () => {
        await start();
        row("python:3").button.click();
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
        expect(api.downloadImage).toHaveBeenCalledTimes(2);
    });

    it("shows why a download failed until the next try", async () => {
        await start();
        row("python:3").button.click();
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
        api.endDownload("no container engine found");
        await flush();

        expect(row("python:3").error).toBe("The download failed: no container engine found");
        expect(row("python:3").button.getAttribute("aria-disabled")).toBe("false");

        // That says nothing about another engine.
        api.catalogue.engine = "colima";
        await start();
        expect(row("python:3").error).toBe("");
    });

    it("shows downloads for jobs and the guide without a way to cancel them", async () => {
        await start();

        api.progress({ pulledFor: "job" });
        await flush();
        expect(row("python:3").state).toBe("Downloading for a job · 100 MB of about 410 MB");
        expect(row("python:3").button.hidden).toBe(true);

        api.progress({ pulledFor: "guide" });
        await flush();
        expect(row("python:3").state).toMatch(/^Downloading for the setup guide/);

        // The user's own download of the same image can still be cancelled.
        api.progress({ id: 2, pulledFor: "user" });
        await flush();
        row("python:3").button.click();
        expect(api.cancelImageDownload).toHaveBeenCalledExactlyOnceWith(2);
    });

    it("leaves out a download on another engine", async () => {
        await start();
        row("python:3").button.click();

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
