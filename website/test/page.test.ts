// @vitest-environment happy-dom
import { describe, expect, it } from "vitest";
import { pageAt, readFile } from "./support/page.ts";

const beforeRelease = pageAt({ firstReleaseIsOut: false });
const afterRelease = pageAt({ firstReleaseIsOut: true });

const addresses = (page: Document) =>
    [...page.querySelectorAll("a")].map((link) => link.getAttribute("href") ?? "");

/** The installers that a release really has, from the workflow that uploads them. */
const RELEASED_FILES = [
    ...new Set(
        readFile("../../../.github/workflows/release.yml").match(/(?<=\bfiles\/)Backyard-[\w.-]+/g),
    ),
];

describe("the page after the first release", () => {
    it("links every installer of a release, and nothing else, without any script", () => {
        const downloads = addresses(afterRelease).filter((address) =>
            address.includes("/download/"),
        );

        expect(RELEASED_FILES).toHaveLength(5);
        expect(downloads.sort()).toEqual(
            RELEASED_FILES.map(
                (file) =>
                    `https://github.com/philfreshman/backyard/releases/latest/download/${file}`,
            ).sort(),
        );
    });
});

describe("the page before the first release", () => {
    it("has no link that leads nowhere yet", () => {
        expect(addresses(beforeRelease).filter((address) => /\/latest\b/.test(address))).toEqual(
            [],
        );
    });

    it("says so", () => {
        expect(beforeRelease.body.textContent).toContain("The first version isn't out yet");
        expect(afterRelease.body.textContent).not.toContain("isn't out yet");
    });
});

const REPOSITORY_FILES = "https://github.com/philfreshman/backyard/blob/main/";

/** The address GitHub gives a heading, for the plain headings that these docs have. */
const headingAddress = (heading: string) =>
    heading
        .toLowerCase()
        .replaceAll(/[^\w\s-]/g, "")
        .trim()
        .replaceAll(/\s/g, "-");
const headingAddresses = (markdown: string) =>
    [...markdown.matchAll(/^#+ (.+)$/gm)].map(([, heading = ""]) => headingAddress(heading));

describe("the page at any time", () => {
    it.each([
        ["before", beforeRelease],
        ["after", afterRelease],
    ])("links only docs and headings that exist (%s the release)", (_time, page) => {
        const links = addresses(page).filter((address) => address.startsWith(REPOSITORY_FILES));

        expect(links.length).toBeGreaterThan(0);
        for (const link of links) {
            const [path = "", heading] = link.slice(REPOSITORY_FILES.length).split("#");
            // Reading a file that isn't there fails the test too.
            const headings = headingAddresses(readFile(`../../../${path}`));
            if (heading) expect(headings).toContain(heading);
        }
    });

    it("loads nothing from other sites", () => {
        const sources = [...afterRelease.querySelectorAll("[src], [srcset], link[href]")].flatMap(
            (part) => ["src", "srcset", "href"].map((name) => part.getAttribute(name) ?? ""),
        );

        expect(sources.filter((source) => /^(\w+:)?\/\//.test(source))).toEqual([]);
    });
});
