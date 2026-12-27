import type { CachedImage, EngineApi, ImageCache } from "../../api";
import { element, required, setText } from "../../shared/dom";
import { formatBytes } from "../../shared/format-bytes";
import { oneAtATime } from "../../shared/one-at-a-time";
import {
    deletionText,
    freedText,
    imageName,
    lastUseText,
    useTexts,
} from "./downloaded-image-texts";

/** What Backyard downloaded, how much space it takes, who uses it, and removing it again. */
export function mountDownloadedImages(
    root: HTMLElement,
    api: EngineApi,
    removed: () => void,
): () => void {
    const list = required(root, "[data-images]");
    const total = required(root, "[data-images-total]");
    const note = required(root, "[data-images-note]");
    const rows = new Map<string, Row>();

    const show = (cache: ImageCache) => {
        const ids = new Set(cache.images.map(({ id }) => id));
        for (const id of rows.keys()) {
            if (!ids.has(id)) removeRow(id);
        }
        for (const [position, image] of cache.images.entries()) {
            const row = rowOf(image.id);
            row.show(image, cache.keptDays);
            // Moving a row takes the focus away from its button.
            const isInPlace = list.children[position] === row.node;
            if (!isInPlace) list.insertBefore(row.node, list.children[position] ?? null);
        }
        total.textContent =
            cache.images.length === 0
                ? "Nothing downloaded"
                : `${cache.images.length} ${cache.images.length === 1 ? "image" : "images"} · up to ${formatBytes(cache.totalSize)} on disk`;
    };
    const showError = (error: unknown) => {
        for (const id of rows.keys()) removeRow(id);
        total.textContent = `Could not read images: ${String(error)}`;
    };
    const rowOf = (id: string): Row => {
        let row = rows.get(id);
        if (!row) {
            row = new Row(deleteImage);
            rows.set(id, row);
        }
        return row;
    };
    const removeRow = (id: string) => {
        const node = rows.get(id)?.node;
        if (node?.contains(document.activeElement)) list.focus();
        node?.remove();
        rows.delete(id);
    };
    // An outdated answer can be about another engine.
    const refresh = oneAtATime((isOutdated) =>
        api.imageCache().then(
            (cache) => isOutdated() || show(cache),
            (error: unknown) => isOutdated() || showError(error),
        ),
    );
    const refreshAll = () => {
        refresh();
        removed();
    };

    const deleteImage = async (image: CachedImage) => {
        const name = imageName(image);
        // So that a screen reader reads the answer also if it is the same as before.
        setText(note, "");
        try {
            setText(note, deletionText(name, await api.deleteImage(image.id)));
        } catch (error) {
            setText(note, `Could not delete ${name}: ${String(error)}`);
        }
        refreshAll();
    };
    required(root, "[data-prune-images]").addEventListener("click", () => {
        api.pruneImages().then(
            ({ spaceReclaimed }) => {
                note.textContent = freedText(spaceReclaimed);
                refreshAll();
            },
            (error: unknown) => {
                note.textContent = `Could not prune: ${String(error)}`;
            },
        );
    });
    return refresh;
}

/** One image. It stays the same element, so that the keyboard focus stays on its button. */
class Row {
    readonly node = element("li", "downloaded-image");
    private readonly name = element("span", "image-name");
    private readonly details = element("div", "downloaded-image-details");
    private readonly button = element("button", "secondary", "Delete");
    private image: CachedImage | undefined;
    private isDeleting = false;

    constructor(private readonly deleteImage: (image: CachedImage) => Promise<void>) {
        this.node.dataset.image = "";
        this.button.type = "button";
        this.button.addEventListener("click", () => void this.press());
        const text = element("div", "downloaded-image-text");
        text.append(this.name, this.details);
        this.node.append(text, this.button);
    }

    show(image: CachedImage, keptDays: number): void {
        this.image = image;
        const name = imageName(image);
        this.name.textContent = name;
        const details = [
            `${formatBytes(image.size)} · ${lastUseText(image.lastUsed)}`,
            ...useTexts(image, keptDays),
        ];
        this.details.replaceChildren(...details.map((text) => element("p", "hint", text)));
        this.button.setAttribute("aria-label", `Delete ${name}`);
    }

    private async press(): Promise<void> {
        if (!this.image || this.isDeleting) return;
        this.showDeleting(true);
        await this.deleteImage(this.image);
        this.showDeleting(false);
    }

    private showDeleting(isDeleting: boolean): void {
        this.isDeleting = isDeleting;
        // Not `disabled`, which would take the focus away meanwhile.
        this.button.setAttribute("aria-disabled", String(isDeleting));
    }
}
