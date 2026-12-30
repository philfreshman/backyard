import type { SpaceItem, SpaceItemStays, TightDownload } from "../../api";
import { formatBytes } from "../../shared/format-bytes";

type CacheKind = Extract<SpaceItem["content"], { kind: "cache" }>["cache"];

const BYTES_PER_GB = 1_000_000_000;

const CACHE_NAMES: Record<CacheKind, string> = {
    tools: "Tool cache",
    packages: "Package cache",
    workspace: "Git cache",
};

export const maximumText = (maximum: number | null): string =>
    maximum === null ? "No limit" : `${maximum / BYTES_PER_GB} GB`;

export function itemName({ content }: SpaceItem): string {
    switch (content.kind) {
        case "image":
            return content.names.join(", ");
        case "oldImage":
            return `Old version of ${content.name}`;
        case "cache":
            return `${CACHE_NAMES[content.cache]} of ${content.repository}`;
        case "runners":
            return "Downloaded versions of the runner";
    }
}

export function staysText(stays: SpaceItemStays): string {
    switch (stays.why) {
        case "usedByJob":
            return "a job is using it";
        case "neededSoon":
            return "an approved run or the check of an image needs it";
        case "downloading":
            return "it is being downloaded";
        case "usedByContainer":
            return stays.container === null
                ? "a container is using it"
                : `the container ${stays.container} is using it`;
        case "keptByEngine":
            return "the engine keeps it, because it has another name or another image is built on it";
        case "failed":
            return "it could not be removed";
    }
}

export const unknownSizesText = (count: number): string =>
    count === 1
        ? "The size of 1 cache is unknown. It doesn't count and stays."
        : `The size of ${count} caches is unknown. They don't count and stay.`;

export const tightDownloadText = ({ used, estimate, maximum }: TightDownload): string =>
    `This may not fit: Backyard's images and caches take up to ${formatBytes(used)}, and your maximum is ${maximumText(maximum)}. By an estimate, this image takes about ${formatBytes(estimate)} once it is unpacked. If that is too much, Backyard removes other images and caches, and also this one if it alone is too large.`;
