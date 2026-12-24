import type { VisitorSystem } from "./visitor-system.ts";

/** Copies what the page has for the visitor's system to its top: the downloads, or why there are none. */
export function offerFittingDownload(page: Document, system: VisitorSystem): void {
    const offer = page.querySelector("[data-fitting-download]");
    const downloads = page.querySelectorAll(
        `[data-system="${system}"] :is([data-files], [data-note])`,
    );
    const reason = page.querySelector<HTMLTemplateElement>(`[data-no-download-for="${system}"]`);
    const parts = reason ? [reason.content] : [...downloads];
    offer?.replaceChildren(...parts.map((part) => part.cloneNode(true)));
}
