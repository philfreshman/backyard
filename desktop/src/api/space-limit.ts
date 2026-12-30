import { invoke } from "./invoke";

/** Something that Backyard may remove from the engine in use. */
export interface SpaceItem {
    key: SpaceItemKey;
    content:
        | { kind: "image"; names: string[] }
        /** What an update replaced. */
        | { kind: "oldImage"; name: string }
        | { kind: "cache"; repository: string; cache: "tools" | "packages" | "workspace" }
        /** The versions of the runner, which all jobs share. */
        | { kind: "runners" };
    size: number;
    /** Null if nothing speaks against removing it. */
    stays: SpaceItemStays | null;
}

interface SpaceItemKey {
    kind: "image" | "cache";
    name: string;
}

export type SpaceItemStays =
    | { why: "usedByJob" }
    /** By an approved run, or by the check of an image. */
    | { why: "neededSoon" }
    | { why: "downloading" }
    /** Null if the engine doesn't say which one. */
    | { why: "usedByContainer"; container: string | null }
    /** It has another name, or another image is built on it. */
    | { why: "keptByEngine" }
    | { why: "failed" };

/** What takes up space, held against a maximum. */
export interface SpaceUsage {
    /** Bytes. Each image counts in full, also the parts that it shares with others. */
    used: number;
    /** In this order. */
    goes: SpaceItem[];
    /** If nothing goes now. */
    firstInLine: SpaceItem | null;
    /** Why the maximum can't be met. Empty if it can. */
    stays: SpaceItem[];
    /** So many caches count nowhere, and stay. */
    unknownSizes: number;
    /** The next job then has to download its image again, unless the user has it. */
    leavesNoImage: boolean;
}

export interface SpaceLimit {
    /** Null if there is no limit. */
    maximum: number | null;
    choices: number[];
    /** The app has just started, so nothing goes yet. */
    isStarting: boolean;
    /** Null if nobody knows. Then `problem` says why. */
    usage: SpaceUsage | null;
    /** If the usage is known: what went wrong the last time that the maximum was checked. */
    problem: string | null;
}

/** A download after which images and caches may take up more than the maximum. */
export interface TightDownload {
    used: number;
    /** What the image takes up once it is unpacked. */
    estimate: number;
    maximum: number;
}

/** The maximum for the images and caches of the engine in use. */
export interface SpaceLimitApi {
    spaceLimit(): Promise<SpaceLimit>;
    /** What another maximum would remove now. */
    previewMaxSpace(maximum: number): Promise<SpaceUsage>;
    /**
     * Saves the maximum, or null for no limit. If something would go that isn't in `shown`, nothing is
     * saved, and the answer is what the user has to confirm instead.
     */
    setMaxSpace(maximum: number | null, shown: SpaceItemKey[]): Promise<SpaceUsage | null>;
    /** Asked before an image with these names is downloaded. Null if it fits, or if nobody knows. */
    tightDownload(names: string[]): Promise<TightDownload | null>;
}

export const spaceLimitApi: SpaceLimitApi = {
    spaceLimit: () => invoke("space_limit"),
    previewMaxSpace: (maximum) => invoke("preview_max_space", { maximum }),
    setMaxSpace: (maximum, shown) => invoke("set_max_space", { maximum, shown }),
    tightDownload: (names) => invoke("tight_download", { names }),
};
