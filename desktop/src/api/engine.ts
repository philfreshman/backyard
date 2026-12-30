import { on } from "./events";
import { invoke } from "./invoke";

export interface CachedImage {
    id: string;
    /** `name:tag`; empty for untagged images. */
    tags: string[];
    size: number;
    /** The linked repositories whose jobs get it unless their workflow names another. */
    chosenFor: string[];
    /** Other repositories whose jobs ran in it in the last `keptDays`. */
    ranFor: string[];
    /** When a job last started in it, in ms. Null if nothing was noted yet. */
    lastUsed: number | null;
}

export interface ImageCache {
    images: CachedImage[];
    /** Sum of image sizes; shared layers count once per image, so disk use is at most this. */
    totalSize: number;
    keptDays: number;
}

/** What became of one image that the user wanted to delete. */
export type ImageDeletion =
    /** The bytes include parts that stay because other images share them. */
    | { name: "deleted"; spaceReclaimed: number }
    /** The engine has it under another name too, or built another image on it. */
    | { name: "kept" }
    /** `repository` is null if the job isn't in the history. */
    | { name: "usedByJobs"; jobs: { name: string; repository: string | null }[] }
    | { name: "usedByContainer"; container: string }
    /** It isn't one of the app's images any more. */
    | { name: "missing" };

/** Disk use of one kind of cache, over every repository. */
export interface CacheGroupSize {
    volumes: number;
    /** Bytes; null when the engine doesn't report volume sizes. */
    size: number | null;
}

export type CacheGroup = "tools" | "gitAndPackages";

export type CacheSizes = Record<CacheGroup, CacheGroupSize>;

export interface ClearedCaches {
    removed: number;
    /** Caches a running job uses; they stay. */
    inUse: number;
}

export type EngineKind = "orbstack" | "docker-desktop" | "colima" | "podman" | "docker";

export type EngineChoice =
    { mode: "auto" } | { mode: "engine"; kind: EngineKind } | { mode: "socket"; path: string };

export type EngineHealth =
    | { state: "healthy"; product: string; version: string; apiVersion: string }
    | { state: "unreachable"; error: string };

export interface EngineStatus {
    choice: EngineChoice;
    /** Every engine this platform can have; `socket` is null when it wasn't found. */
    engines: { kind: EngineKind; label: string; socket: string | null }[];
    /** The socket jobs use, if the choice resolves to one. */
    socket: string | null;
    health: EngineHealth;
}

/** An engine this machine can have, and what it takes to get it running. */
export interface EngineOption {
    kind: EngineKind;
    label: string;
    setup:
        | { name: "notInstalled" }
        /** `startEngine` starts it. */
        | { name: "startable" }
        /** The user has to run this in a terminal. */
        | { name: "inTerminal"; command: string };
}

export type ImageDownload =
    | { name: "notStarted" }
    /** `isEstimate`: the engine hasn't said the whole size yet, so the total can still change. */
    | { name: "downloading"; received: number; total: number; isEstimate: boolean }
    | { name: "unpacking" }
    | { name: "ready" }
    | { name: "failed"; error: string };

/** `foreign`: it is there, but the app didn't download it, so it never removes it. */
type ImagePresence = "unknown" | "missing" | "own" | "foreign";

/** An image that the app offers from the start, or one that the user added. */
export interface CatalogueImage {
    /** What it is for. Null for an image that the user added. */
    title: string | null;
    reference: string;
    /**
     * About how many bytes the download has, for the engine's kind of processor. Null for an image that
     * the user added.
     */
    downloadSize: number | null;
    presence: ImagePresence;
}

export interface ImageCatalogue {
    images: CatalogueImage[];
    /** The engine that the images are on, if it says who it is. */
    engine: string | null;
    /** Why nobody knows which images are there. */
    problem: string | null;
}

export interface ImagePull {
    /** For cancelling this very download. */
    id: number;
    engine: string | null;
    reference: string;
    /** Only a download for the user can be cancelled. */
    pulledFor: "user" | "job" | "guide" | "check" | "night";
    progress: ImageDownload;
}

/** The downloads that are running, and why the last ones that the user started failed. */
export interface ImagePulls {
    running: ImagePull[];
    failures: { engine: string | null; reference: string; error: string }[];
}

/** How an image that the app downloaded compares to the one in its registry. */
export interface ImageUpdate {
    /** Of the version on disk. */
    id: string;
    /** As in the catalogue. An image has one entry for each of its names. */
    reference: string;
    /** `unknown`: nobody could tell. Some engines can't look into a registry at all. */
    state: "current" | "available" | "unknown";
}

/** Why no job can start in an image. */
export type ImageProblem =
    | "noShell"
    | "notRoot"
    | "noCurl"
    | "noTar"
    | "noCurlAndNoTar"
    | "noGzip"
    | "noCertificates"
    | "runnerDoesNotStart";

/** What became of an image that the user wanted to add to the list. */
export type ImageAddition =
    /** `reference` is its name in the list. */
    | { name: "added"; reference: string }
    | { name: "alreadyListed"; reference: string }
    | { name: "cancelled" }
    /** The registry doesn't give it out. `reason` is a text for the user. */
    | { name: "refused"; reason: string }
    | { name: "wrongProcessor" }
    | { name: "unfit"; problem: ImageProblem };

/** What the engine settings need from the app shell. */
export interface EngineApi {
    engineStatus(): Promise<EngineStatus>;
    setEngine(choice: EngineChoice): Promise<EngineStatus>;
    imageCache(): Promise<ImageCache>;
    /** Removes the images that the app downloaded and no container uses. */
    pruneImages(): Promise<{ spaceReclaimed: number }>;
    /** Removes one image that the app downloaded, unless a job or another container uses it. */
    deleteImage(id: string): Promise<ImageDeletion>;
    /** A download of an image ended, whoever started it. */
    onImagesChanged(listener: () => void): Promise<void>;
    imageCatalogue(): Promise<ImageCatalogue>;
    /** Answers at once, also while the engine is busy. */
    imagePulls(): Promise<ImagePulls>;
    /** Ends with the download. `imagePulls` tells whether it failed. */
    downloadImage(reference: string): Promise<void>;
    cancelImageDownload(id: number): Promise<void>;
    /**
     * Leaves out images that never change. Can take a while, since the engine asks the registries. The
     * app keeps their answers for some hours.
     */
    imageUpdates(): Promise<ImageUpdate[]>;
    /** Downloads the newer version of an image. False if there was nothing to update. */
    updateImage(id: string): Promise<boolean>;
    /** Whether the images that the app downloaded are updated at night. */
    automaticImageUpdates(): Promise<boolean>;
    setAutomaticImageUpdates(automatic: boolean): Promise<void>;
    /** A download of an image began or got further. */
    onImageProgress(listener: () => void): Promise<void>;
    /** Adds an image to the list if a job can start in it. Finding that out can take minutes. */
    addImage(name: string): Promise<ImageAddition>;
    /** Ends the `addImage` that is running. */
    cancelImageCheck(): Promise<void>;
    /** Takes an image that the user added out of the list. It stays on the engine. */
    removeAddedImage(reference: string): Promise<void>;
    /** The user added an image or removed one. Gets every image to suggest from now on. */
    onSuggestedImages(listener: (images: string[]) => void): Promise<void>;
    cacheSizes(): Promise<CacheSizes>;
    /** Removes the group's cache volumes of every repository, except those a job uses. */
    clearCache(group: CacheGroup): Promise<ClearedCaches>;
    /** A job ended, so caches may have grown. */
    onCachesChanged(listener: () => void): Promise<void>;
}

export const engineApi: EngineApi = {
    engineStatus: () => invoke("engine_status"),
    setEngine: (choice) => invoke("set_engine", { choice }),
    imageCache: () => invoke("image_cache"),
    pruneImages: () => invoke("prune_images"),
    deleteImage: (id) => invoke("delete_image", { id }),
    onImagesChanged: (listener) => on("images-changed", listener),
    imageCatalogue: () => invoke("image_catalogue"),
    imagePulls: () => invoke("image_pulls"),
    downloadImage: (reference) => invoke("download_image", { reference }),
    cancelImageDownload: (id) => invoke("cancel_image_download", { id }),
    imageUpdates: () => invoke("image_updates"),
    updateImage: (id) => invoke("update_image", { id }),
    automaticImageUpdates: () => invoke("automatic_image_updates"),
    setAutomaticImageUpdates: (automatic) => invoke("set_automatic_image_updates", { automatic }),
    onImageProgress: (listener) => on("image-progress", listener),
    addImage: (name) => invoke("add_image", { name }),
    cancelImageCheck: () => invoke("cancel_image_check"),
    removeAddedImage: (reference) => invoke("remove_added_image", { reference }),
    onSuggestedImages: (listener) => on("suggested-images-changed", listener),
    cacheSizes: () => invoke("cache_sizes"),
    clearCache: (group) => invoke("clear_cache", { group }),
    onCachesChanged: (listener) => on("caches-changed", listener),
};
