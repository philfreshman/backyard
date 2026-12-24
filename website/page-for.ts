/**
 * Leaves out what doesn't fit from index.html. Parts for only one of the two times stand between
 * `<!-- before-release -->` or `<!-- after-release -->` and the same with a slash.
 */
export function pageFor(html: string, { firstReleaseIsOut }: { firstReleaseIsOut: boolean }) {
    const unfitting = firstReleaseIsOut ? "before-release" : "after-release";
    return html.replaceAll(new RegExp(`<!-- ${unfitting} -->.*?<!-- /${unfitting} -->`, "gs"), "");
}
