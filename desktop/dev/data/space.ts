import type { SpaceItem } from "../../src/api";
import { ALSO_READY, READY } from "./repositories";

const GB = 1_000_000_000;

const image = (name: string, size: number): SpaceItem => ({
    key: { kind: "image", name },
    content: { kind: "image", names: [name] },
    size,
    stays: null,
});

const cache = (
    repository: string,
    kind: Extract<SpaceItem["content"], { kind: "cache" }>["cache"],
    size: number,
): SpaceItem => ({
    key: { kind: "cache", name: `${repository} ${kind}` },
    content: { kind: "cache", repository, cache: kind },
    size,
    stays: null,
});

/** In the order in which they go. The smallest maximum can't be met. */
export const SPACE_ITEMS: SpaceItem[] = [
    {
        key: { kind: "image", name: "old" },
        content: { kind: "oldImage", name: "node:lts" },
        size: 1.7 * GB,
        stays: null,
    },
    image("ruby:4", 14.2 * GB),
    cache(ALSO_READY, "packages", 6.1 * GB),
    cache(ALSO_READY, "tools", 1.2 * GB),
    image("node:lts", 12.4 * GB),
    {
        ...image("ghcr.io/catthehacker/ubuntu:act-24.04", 23.8 * GB),
        stays: { why: "usedByJob" },
    },
    { ...cache(READY, "workspace", 3.9 * GB), stays: { why: "usedByJob" } },
];

export const UNKNOWN_SIZES = 2;
