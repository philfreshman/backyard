import { vi } from "vitest";
import type { SpaceItem, SpaceLimit, SpaceLimitApi, SpaceUsage } from "../../src/api";

export const GB = 1_000_000_000;

export const imageItem = (name: string, change: Partial<SpaceItem> = {}): SpaceItem => ({
    key: { kind: "image", name: `sha256:${name}` },
    content: { kind: "image", names: [name] },
    size: 10 * GB,
    stays: null,
    ...change,
});

export const usage = (change: Partial<SpaceUsage> = {}): SpaceUsage => ({
    used: 45 * GB,
    goes: [],
    firstInLine: imageItem("ruby:4"),
    stays: [],
    unknownSizes: 0,
    leavesNoImage: false,
    ...change,
});

/** The part of the app shell that keeps images and caches below a maximum. */
export class FakeSpaceLimit {
    limit: SpaceLimit = {
        maximum: null,
        choices: [20 * GB, 50 * GB],
        isStarting: false,
        usage: usage(),
        problem: null,
    };
    private readonly listeners: Record<"images" | "caches", (() => void)[]> = {
        images: [],
        caches: [],
    };

    tellChangeOf(what: "images" | "caches"): void {
        for (const listener of this.listeners[what]) listener();
    }

    readonly api = {
        spaceLimit: vi.fn<SpaceLimitApi["spaceLimit"]>(async () => structuredClone(this.limit)),
        previewMaxSpace: vi.fn<SpaceLimitApi["previewMaxSpace"]>(async () => usage()),
        setMaxSpace: vi.fn<SpaceLimitApi["setMaxSpace"]>(async (maximum) => {
            this.limit = { ...this.limit, maximum };
            return null;
        }),
        tightDownload: vi.fn<SpaceLimitApi["tightDownload"]>(async () => null),
        onImagesChanged: async (listener: () => void) => {
            this.listeners.images.push(listener);
        },
        onCachesChanged: async (listener: () => void) => {
            this.listeners.caches.push(listener);
        },
    };
}
