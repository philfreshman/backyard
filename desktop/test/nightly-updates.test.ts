// @vitest-environment happy-dom
import { beforeEach, describe, expect, it } from "vitest";
import { nightlyUpdates } from "../src/features/settings/nightly-updates";
import { FakeImages } from "./support/images";

let api: FakeImages;
let node: HTMLElement;

const flush = () => new Promise((resolve) => setTimeout(resolve, 0));
const checkbox = () => node.querySelector("input") as HTMLInputElement;
const error = () => node.querySelector<HTMLElement>("[role=alert]:not([hidden])")?.textContent;

async function open(): Promise<void> {
    node = nightlyUpdates(api);
    document.body.replaceChildren(node);
    await flush();
}

beforeEach(() => {
    api = new FakeImages();
});

describe("the choice to update images at night", () => {
    it("shows what is saved", async () => {
        await open();
        expect(checkbox().checked).toBe(false);

        api.isUpdatedAtNight = true;
        await open();
        expect(checkbox().checked).toBe(true);
        expect(error()).toBeUndefined();
    });

    it("is saved", async () => {
        await open();

        checkbox().click();
        await flush();
        expect(api.setAutomaticImageUpdates).toHaveBeenLastCalledWith(true);
        expect(checkbox().checked).toBe(true);

        checkbox().click();
        await flush();
        expect(api.setAutomaticImageUpdates).toHaveBeenLastCalledWith(false);
        expect(checkbox().checked).toBe(false);
    });

    it("goes back if it could not be saved", async () => {
        await open();
        api.setAutomaticImageUpdates.mockRejectedValueOnce("disk full");

        checkbox().click();
        await flush();
        expect(checkbox().checked).toBe(false);
        expect(error()).toBe("Could not save this: disk full");

        checkbox().click();
        await flush();
        expect(checkbox().checked).toBe(true);
        expect(error()).toBeUndefined();
    });

    it("can't be changed while nobody knows what is saved", async () => {
        api.automaticImageUpdates.mockRejectedValue("settings.json can't be read");

        await open();

        expect(checkbox().disabled).toBe(true);
        expect(error()).toBe("Could not read this: settings.json can't be read");
    });
});
