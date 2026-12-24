import { readFileSync } from "node:fs";
import { pageFor } from "../../page-for.ts";

export const readFile = (path: string) => readFileSync(new URL(path, import.meta.url), "utf8");

/** The page as visitors get it, before the first release or after it. */
export const pageAt = (release: { firstReleaseIsOut: boolean }): Document =>
    new DOMParser().parseFromString(pageFor(readFile("../../index.html"), release), "text/html");
