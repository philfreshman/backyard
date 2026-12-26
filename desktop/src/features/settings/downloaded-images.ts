import type { EngineApi, ImageCache } from "../../api";
import { element, required } from "../../shared/dom";
import { formatBytes } from "../../shared/format-bytes";
import { oneAtATime } from "../../shared/one-at-a-time";

/** What Backyard downloaded, how much space it takes, and pruning. */
export function mountDownloadedImages(
    root: HTMLElement,
    api: EngineApi,
    pruned: () => void,
): () => void {
    const list = required(root, "[data-images]");
    const total = required(root, "[data-images-total]");
    const note = required(root, "[data-images-note]");

    const show = (cache: ImageCache) => {
        list.replaceChildren(...cache.images.map(imageRow));
        total.textContent =
            cache.images.length === 0
                ? "Nothing downloaded"
                : `${cache.images.length} ${cache.images.length === 1 ? "image" : "images"} · up to ${formatBytes(cache.totalSize)} on disk`;
    };
    const showError = (error: unknown) => {
        list.replaceChildren();
        total.textContent = `Could not read images: ${String(error)}`;
    };
    // An outdated answer can be about another engine.
    const refresh = oneAtATime((isOutdated) =>
        api.imageCache().then(
            (cache) => isOutdated() || show(cache),
            (error: unknown) => isOutdated() || showError(error),
        ),
    );

    required(root, "[data-prune-images]").addEventListener("click", () => {
        api.pruneImages().then(
            ({ spaceReclaimed }) => {
                note.textContent = `Freed ${formatBytes(spaceReclaimed)}`;
                refresh();
                pruned();
            },
            (error: unknown) => {
                note.textContent = `Could not prune: ${String(error)}`;
            },
        );
    });
    return refresh;
}

function imageRow(image: ImageCache["images"][number]): HTMLElement {
    const row = element("li", "image");
    row.dataset.image = "";
    const name = image.tags.length > 0 ? image.tags.join(", ") : `Untagged ${image.id}`;
    row.append(
        element("span", "image-name", name),
        element("span", "hint", formatBytes(image.size)),
    );
    return row;
}
