import type { CachedImage, EngineApi, ImageCache, ImageUpdate, TightDownload } from "../../api";
import { element, required, setText } from "../../shared/dom";
import { formatBytes } from "../../shared/format-bytes";
import { oneAtATime } from "../../shared/one-at-a-time";
import {
    deletionText,
    freedText,
    imageName,
    lastUseText,
    updateStateOf,
    updateText,
    useTexts,
} from "./downloaded-image-texts";
import { type ImageList, UPDATE_AVAILABLE } from "./image-updates";
import { DownloadWarnings, type TightDownloadApi, TightDownloadQuestion } from "./tight-download";

/** What Backyard downloaded, how much space it takes, who uses it, updating it, and removing it again. */
export function mountDownloadedImages(
    root: HTMLElement,
    api: EngineApi & TightDownloadApi,
    removed: () => void,
): ImageList {
    const list = required(root, "[data-images]");
    const total = required(root, "[data-images-total]");
    const note = required(root, "[data-images-note]");
    const rows = new Map<string, Row>();
    const warnings = new DownloadWarnings(api);
    let shown: ImageCache | undefined;
    let updates: ImageUpdate[] = [];

    const show = (cache: ImageCache) => {
        shown = cache;
        const ids = new Set(cache.images.map(({ id }) => id));
        for (const id of rows.keys()) {
            if (!ids.has(id)) removeRow(id);
        }
        for (const [position, image] of cache.images.entries()) {
            const row = rowOf(image.id);
            row.show(image, cache.keptDays, updateStateOf(image, updates));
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
        shown = undefined;
        for (const id of rows.keys()) removeRow(id);
        total.textContent = `Could not read images: ${String(error)}`;
    };
    const rowOf = (id: string): Row => {
        let row = rows.get(id);
        if (!row) {
            row = new Row(updateImage, deleteImage);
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

    /** Notes how it ended. */
    const change = async (task: () => Promise<string>, problem: string) => {
        // So that a screen reader reads the answer also if it is the same as before.
        setText(note, "");
        try {
            setText(note, await task());
        } catch (error) {
            setText(note, `${problem}: ${String(error)}`);
        }
        refreshAll();
    };
    const deleteImage = (image: CachedImage) => {
        const name = imageName(image);
        const task = async () => deletionText(name, await api.deleteImage(image.id));
        return change(task, `Could not delete ${name}`);
    };
    const updateImage = async (image: CachedImage) => {
        // Its answer would do nothing while the button is busy.
        rows.get(image.id)?.closeQuestion();
        const warning = await warnings.before(image.tags);
        const row = rows.get(image.id);
        // Meanwhile it can have been updated, or the user chosen another engine.
        if (!row?.offersUpdate) return;
        if (warning === null) return startUpdate(image);
        row.ask(warning, () => startUpdate(image));
    };
    const startUpdate = (image: CachedImage) => {
        const name = imageName(image);
        const task = async () => updateText(name, await api.updateImage(image.id));
        return change(task, `Could not update ${name}`);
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
    return {
        refresh,
        showUpdates: (found) => {
            updates = found;
            if (shown) show(shown);
        },
        maximumChanged: () => {
            warnings.maximumChanged();
            for (const row of rows.values()) row.closeQuestion();
        },
    };
}

/** One image. It stays the same element, so that the keyboard focus stays on its button. */
class Row {
    readonly node = element("li", "downloaded-image");
    private readonly name = element("span", "image-name");
    private readonly details = element("div", "downloaded-image-details");
    private readonly updateButton: TaskButton;
    private readonly deleteButton: TaskButton;
    private readonly question: TightDownloadQuestion;
    private image: CachedImage | undefined;
    offersUpdate = false;

    constructor(
        updateImage: (image: CachedImage) => Promise<void>,
        deleteImage: (image: CachedImage) => Promise<void>,
    ) {
        this.node.dataset.image = "";
        const update = () => this.with(updateImage);
        this.updateButton = new TaskButton("Update", "Updating…", update, () =>
            this.showUpdateButton(),
        );
        this.deleteButton = new TaskButton("Delete", "Delete", () => this.with(deleteImage));
        const text = element("div", "downloaded-image-text");
        text.append(this.name, this.details);
        const buttons = element("div", "downloaded-image-buttons");
        buttons.append(this.updateButton.node, this.deleteButton.node);
        this.question = new TightDownloadQuestion(this.node, "Update", this.updateButton.node);
        this.node.append(text, buttons, this.question.node);
    }

    /** Before an update whose download may not fit. */
    ask(warning: TightDownload, update: () => Promise<void>): void {
        this.question.ask(warning, () => void this.updateButton.run(update));
    }

    closeQuestion(): void {
        this.question.close();
    }

    show(image: CachedImage, keptDays: number, update: ImageUpdate["state"] | undefined): void {
        this.image = image;
        const name = imageName(image);
        this.name.textContent = name;
        const details = [
            `${formatBytes(image.size)} · ${lastUseText(image.lastUsed)}`,
            ...useTexts(image, keptDays),
        ];
        const lines = details.map((text) => element("p", "hint", text));
        if (update === "available") lines.push(element("p", "hint image-update", UPDATE_AVAILABLE));
        if (update === "unknown") lines.push(element("p", "hint", "Could not check for updates"));
        this.details.replaceChildren(...lines);
        this.updateButton.nameFor(name);
        this.deleteButton.nameFor(name);
        this.offersUpdate = update === "available";
        this.showUpdateButton();
    }

    private showUpdateButton(): void {
        const { node, isBusy } = this.updateButton;
        const isShown = this.offersUpdate || isBusy;
        if (!this.offersUpdate) this.question.close();
        if (!isShown && document.activeElement === node) this.deleteButton.node.focus();
        node.hidden = !isShown;
    }

    private async with(task: (image: CachedImage) => Promise<void>): Promise<void> {
        if (this.image) await task(this.image);
    }
}

/** A button whose task runs only once at a time. */
class TaskButton {
    readonly node: HTMLButtonElement;
    isBusy = false;

    constructor(
        private readonly text: string,
        private readonly busyText: string,
        private readonly task: () => Promise<void>,
        private readonly ended = () => {},
    ) {
        this.node = element("button", "secondary", text);
        this.node.type = "button";
        this.node.addEventListener("click", () => void this.run(this.task));
    }

    /** Tells a screen reader which image it is about. */
    nameFor(image: string): void {
        this.node.setAttribute("aria-label", `${this.text} ${image}`);
    }

    async run(task: () => Promise<void>): Promise<void> {
        if (this.isBusy) return;
        this.showBusy(true);
        await task();
        this.showBusy(false);
        this.ended();
    }

    private showBusy(isBusy: boolean): void {
        this.isBusy = isBusy;
        this.node.textContent = isBusy ? this.busyText : this.text;
        // Not `disabled`, which would take the focus away meanwhile.
        this.node.setAttribute("aria-disabled", String(isBusy));
    }
}
