// @vitest-environment happy-dom
import { beforeEach, describe, expect, it } from "vitest";
import type { ImageAddition } from "../src/api";
import { mountAddImage } from "../src/features/settings/add-image";
import { additionText } from "../src/features/settings/add-image-texts";
import { FakeImages } from "./support/images";

let api: FakeImages;
let root: HTMLElement;

const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

beforeEach(() => {
    api = new FakeImages();
    document.body.innerHTML = "";
    root = document.createElement("div");
    document.body.append(root);
    mountAddImage(root, api);
});

function find<T extends HTMLElement>(selector: string): T {
    const node = root.querySelector<T>(selector);
    if (!node) throw new Error(`no ${selector}`);
    return node;
}

const input = () => find<HTMLInputElement>("input");
const submit = () => find<HTMLButtonElement>("[data-check-image]");
const cancel = () => find<HTMLButtonElement>("[data-cancel-check]");
const progress = () => find("[data-check-progress]");
const state = () => find("[data-check-state]").textContent;
const bar = () => find<HTMLProgressElement>("progress");
const note = () => find("[data-add-image-note]").textContent;

const add = (name: string) => {
    input().value = name;
    submit().click();
};

describe("adding an image", () => {
    it("shows the check from the download to the end", async () => {
        submit().focus();
        add("  octo/ci:1 ");
        submit().click();

        expect(api.addImage).toHaveBeenCalledExactlyOnceWith("octo/ci:1");
        expect(progress().hidden).toBe(false);
        expect(input().readOnly).toBe(true);
        expect(document.activeElement).toBe(cancel());

        // Somebody else's download says nothing about this one.
        const downloading = { name: "downloading", total: 30_000_000 } as const;
        api.progress({ progress: { ...downloading, received: 1_000_000, isEstimate: true } });
        await flush();
        expect(state()).toMatch(/^Checking whether a job can start/);

        const check = { id: 2, reference: "octo/ci:1", pulledFor: "check" } as const;
        api.progress({
            ...check,
            progress: { ...downloading, received: 20_000_000, isEstimate: true },
        });
        await flush();
        expect(state()).toBe("Downloading · 20 MB so far");
        expect(bar().hasAttribute("value")).toBe(false);

        api.progress({
            ...check,
            progress: { ...downloading, received: 20_000_000, isEstimate: false },
        });
        await flush();
        expect(state()).toBe("Downloading · 20 MB of 30 MB");
        expect(bar().value).toBe(20_000_000);

        api.progress({ ...check, progress: { name: "unpacking" } });
        await flush();
        expect(state()).toBe("Downloading · unpacking");

        api.pulls.running = [];
        api.tellProgress();
        await flush();
        expect(state()).toMatch(/^Checking whether a job can start/);
        expect(bar().hasAttribute("value")).toBe(false);

        api.endCheck({ name: "added", reference: "octo/ci:1" });
        await flush();
        expect(note()).toMatch(/^Added octo\/ci:1\./);
        expect(progress().hidden).toBe(true);
        expect(input().value).toBe("");
        expect(input().readOnly).toBe(false);
        expect(document.activeElement).toBe(submit());
    });

    it("keeps the name of an image that was refused, and can check it again", async () => {
        add("ubuntu:24.04");
        api.endCheck({ name: "unfit", problem: "noCurl" });
        await flush();

        expect(note()).toMatch(/^Jobs can't start in ubuntu:24\.04: curl is missing\./);
        expect(input().value).toBe("ubuntu:24.04");

        submit().click();
        expect(note()).toBe("");
        expect(api.addImage).toHaveBeenCalledTimes(2);
    });

    it("cancels the check", async () => {
        add("octo/ci:1");

        cancel().click();
        expect(api.cancelImageCheck).toHaveBeenCalledOnce();
        // It takes a moment until the container is gone.
        expect(progress().hidden).toBe(false);
        api.endCheck({ name: "cancelled" });
        await flush();

        expect(note()).toBe("Cancelled. octo/ci:1 was not added.");
        expect(progress().hidden).toBe(true);
        expect(submit().hidden).toBe(false);
        expect(cancel().hidden).toBe(true);
    });

    it("does not blame the image when nobody could check it", async () => {
        add("octo/ci:1");
        api.failCheck("no container engine found");
        await flush();

        expect(note()).toBe("Could not check octo/ci:1: no container engine found");
        expect(submit().hidden).toBe(false);
    });

    it("checks nothing without a name", () => {
        add("  ");

        expect(api.addImage).not.toHaveBeenCalled();
    });
});

describe("the texts about the end of a check", () => {
    it("say what to do about every result", () => {
        const text = (addition: ImageAddition) => additionText("docker.io/octo/ci", addition);

        expect(text({ name: "alreadyListed", reference: "octo/ci:latest" })).toBe(
            "octo/ci:latest is already in the list.",
        );
        expect(text({ name: "refused", reason: "Run `docker login`." })).toBe(
            "Run `docker login`.",
        );
        expect(text({ name: "wrongProcessor" })).toMatch(/kind of processor/);
        expect(text({ name: "unfit", problem: "noCurlAndNoTar" })).toMatch(
            /curl and tar are missing.*was not added.*Downloaded by Backyard/,
        );
        expect(text({ name: "unfit", problem: "runnerDoesNotStart" })).toMatch(/Alpine/);
    });
});
