import type { EngineApi, ImageUpdate } from "../../api";
import { oneAtATime } from "../../shared/one-at-a-time";

/** The mark of an outdated image. */
export const UPDATE_AVAILABLE = "Update available";

/** A list of images that marks the outdated ones. */
export interface ImageList {
    /** Looks again at what is on the engine. */
    refresh(): void;
    showUpdates(updates: ImageUpdate[]): void;
    /** What the list says about the maximum for images and caches no longer holds. */
    maximumChanged(): void;
}

/**
 * Finds out which images have an update, and tells the `lists`. Asks only while `isVisible`: a registry
 * can count every question as a download.
 */
export class ImageUpdates {
    constructor(
        private readonly api: Pick<EngineApi, "imageUpdates">,
        private readonly isVisible: () => boolean,
        private readonly lists: ImageList[],
    ) {}

    readonly refresh = oneAtATime(async (isOutdated) => {
        if (!this.isVisible()) return;
        // The lists themselves say when no engine answers.
        const updates = await this.api.imageUpdates().catch(() => []);
        if (!isOutdated()) this.show(updates);
    });

    /** For another engine, which has its own images. */
    forget(): void {
        this.show([]);
    }

    private show(updates: ImageUpdate[]): void {
        for (const list of this.lists) list.showUpdates(updates);
    }
}
