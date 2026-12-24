// @vitest-environment happy-dom
import { beforeEach, describe, expect, it } from "vitest";
import { offerFittingDownload } from "../src/fitting-download.ts";
import { pageAt } from "./support/page.ts";

let page: Document;
beforeEach(() => {
    page = pageAt({ firstReleaseIsOut: true });
});

const intro = () => page.querySelector(".intro") as HTMLElement;
const offeredFiles = () =>
    [...intro().querySelectorAll("a")]
        .map((link) => link.getAttribute("href")?.split("/download/")[1])
        .filter((file) => file !== undefined);

describe("offerFittingDownload", () => {
    it("offers a Mac both processors, and says how to tell which one it has", () => {
        offerFittingDownload(page, "mac");

        expect(offeredFiles()).toEqual([
            "Backyard-mac-apple-silicon.dmg",
            "Backyard-mac-intel.dmg",
        ]);
        expect(intro().textContent).toContain("About This Mac");
    });

    it("offers Windows the installer together with the warning that Windows shows", () => {
        offerFittingDownload(page, "windows");

        expect(offeredFiles()).toEqual(["Backyard-windows-x64-setup.exe"]);
        expect(intro().textContent).toContain("Windows protected your PC");
    });

    // Not every browser on Windows tells an ARM processor, so the text has to.
    it.each(["windows", "linux"] as const)(
        "says which processor the %s download needs",
        (system) => {
            offerFittingDownload(page, system);

            expect(intro().textContent).toMatch(/Intel (or|and) AMD processor/);
        },
    );

    it("offers Linux both files", () => {
        offerFittingDownload(page, "linux");

        expect(offeredFiles()).toEqual(["Backyard-linux-x64.deb", "Backyard-linux-x64.AppImage"]);
    });

    it.each([
        ["phone-or-tablet", "not on a phone or tablet"],
        ["windows-on-arm", "no download for Windows on ARM"],
        ["linux-on-arm", "no download for Linux on ARM"],
    ] as const)(
        "says that there is nothing for %s, instead of a wrong download",
        (system, text) => {
            offerFittingDownload(page, system);

            expect(offeredFiles()).toEqual([]);
            expect(intro().textContent).toContain(text);
        },
    );

    it("claims nothing about a system it doesn't know", () => {
        const untouched = intro().innerHTML;

        offerFittingDownload(page, "unknown");

        expect(intro().innerHTML).toBe(untouched);
    });

    it("always leaves the way to all downloads", () => {
        offerFittingDownload(page, "mac");

        expect(intro().querySelector('a[href="#download"]')).not.toBeNull();
        expect(page.querySelectorAll('#download ~ .systems a[href*="/download/"]')).toHaveLength(5);
    });

    it("changes nothing before the first release", () => {
        page = pageAt({ firstReleaseIsOut: false });
        const untouched = page.body.innerHTML;

        offerFittingDownload(page, "mac");

        expect(page.body.innerHTML).toBe(untouched);
    });
});
