import type {
    CachedImage,
    CatalogueImage,
    EngineApi,
    ImageAddition,
    ImageDeletion,
    ImagePull,
} from "../../src/api";
import {
    DEFAULT_IMAGE,
    ENGINE,
    IMAGES,
    JOBS_IN_DEFAULT_IMAGE,
    PULLS,
    REFUSED_IMAGES,
    UNKNOWN_SIZE,
    UPDATES,
    USES,
} from "../data/images";

type ImageApi = Pick<
    EngineApi,
    | "imageCache"
    | "pruneImages"
    | "deleteImage"
    | "onImagesChanged"
    | "imageCatalogue"
    | "imagePulls"
    | "downloadImage"
    | "cancelImageDownload"
    | "imageUpdates"
    | "updateImage"
    | "automaticImageUpdates"
    | "setAutomaticImageUpdates"
    | "onImageProgress"
    | "addImage"
    | "cancelImageCheck"
    | "removeAddedImage"
    | "onSuggestedImages"
>;

const DOWNLOAD_PARTS = 10;
const PART_MS = 400;
/** The part of a check that runs in a container. */
const CHECK_PARTS = 10;
/** About how much bigger an image gets by unpacking it. */
const UNPACKED = 3;

const KEPT_DAYS = 90;
const NO_USE = { chosenFor: [], ranFor: [], lastUsed: null };

const wait = (duration: number) => new Promise((resolve) => setTimeout(resolve, duration));

const cachedImage = ({ reference, downloadSize }: CatalogueImage): CachedImage => ({
    id: reference,
    tags: [reference],
    size: (downloadSize ?? UNKNOWN_SIZE) * UNPACKED,
    ...(USES[reference] ?? NO_USE),
});

const sizeOf = (images: CachedImage[]) => images.reduce((sum, { size }) => sum + size, 0);

/** The images of the engine. A download that the user starts goes on until it is there. */
export function imageApi(): ImageApi {
    let images = IMAGES;
    let { running, failures } = PULLS;
    let updates = UPDATES;
    let isUpdatedAtNight = false;
    let lastId = Math.max(...running.map(({ id }) => id));
    let tellSuggestions = (_images: string[]) => {};
    let isCheckCancelled = false;
    const progressListeners: (() => void)[] = [];
    const tellProgress = () => {
        for (const listener of progressListeners) listener();
    };
    let tellChange = () => {};

    const downloadedByApp = () =>
        images.filter(({ presence }) => presence === "own").map(cachedImage);
    const setPresence = (reference: string, presence: CatalogueImage["presence"]) => {
        images = images.map((one) => (one.reference === reference ? { ...one, presence } : one));
    };
    const changeList = (listed: CatalogueImage[]) => {
        images = listed;
        tellChange();
        tellSuggestions(listed.map(({ reference }) => reference));
    };
    const show = (pull: ImagePull) => {
        running = [...running.filter(({ id }) => id !== pull.id), pull];
        tellProgress();
    };
    const end = (ended: number) => {
        running = running.filter(({ id }) => id !== ended);
        tellProgress();
    };

    /** Whether it wasn't cancelled. */
    const download = async (
        reference: string,
        total: number,
        pulledFor: ImagePull["pulledFor"],
    ): Promise<boolean> => {
        lastId += 1;
        const id = lastId;
        const pull = { id, engine: ENGINE, reference, pulledFor };
        for (let part = 0; part < DOWNLOAD_PARTS; part += 1) {
            const received = (total * part) / DOWNLOAD_PARTS;
            show({
                ...pull,
                progress: { name: "downloading", received, total, isEstimate: false },
            });
            await wait(PART_MS);
            const isCancelled = !running.some((one) => one.id === id);
            if (isCancelled) return false;
        }
        setPresence(reference, "own");
        end(id);
        tellChange();
        return true;
    };
    const check = async (reference: string): Promise<ImageAddition> => {
        if (!(await download(reference, UNKNOWN_SIZE, "check"))) return { name: "cancelled" };
        for (let part = 0; part < CHECK_PARTS; part += 1) {
            await wait(PART_MS);
            if (isCheckCancelled) return { name: "cancelled" };
        }
        changeList([...images, { title: null, reference, downloadSize: null, presence: "own" }]);
        return { name: "added", reference };
    };

    return {
        imageCache: async () => {
            const cached = downloadedByApp();
            return { images: cached, totalSize: sizeOf(cached), keptDays: KEPT_DAYS };
        },
        pruneImages: async () => {
            const unused = downloadedByApp().filter(({ id }) => id !== DEFAULT_IMAGE);
            for (const { id } of unused) setPresence(id, "missing");
            return { spaceReclaimed: sizeOf(unused) };
        },
        deleteImage: async (id): Promise<ImageDeletion> => {
            const image = downloadedByApp().find((one) => one.id === id);
            if (!image) return { name: "missing" };
            if (id === DEFAULT_IMAGE) return { name: "usedByJobs", jobs: JOBS_IN_DEFAULT_IMAGE };
            setPresence(id, "missing");
            return { name: "deleted", spaceReclaimed: image.size };
        },
        onImagesChanged: async (listener) => {
            tellChange = listener;
        },
        imageCatalogue: async () => ({ images, engine: ENGINE, problem: null }),
        imagePulls: async () => ({ running, failures }),
        downloadImage: async (reference) => {
            failures = failures.filter((failure) => failure.reference !== reference);
            const image = images.find((one) => one.reference === reference);
            if (image) await download(reference, image.downloadSize ?? UNKNOWN_SIZE, "user");
        },
        cancelImageDownload: async (id) => end(id),
        imageUpdates: async () =>
            downloadedByApp().map(({ id }) => ({
                id,
                reference: id,
                state: updates[id] ?? "current",
            })),
        updateImage: async (id) => {
            const size = images.find(({ reference }) => reference === id)?.downloadSize;
            if (!(await download(id, size ?? UNKNOWN_SIZE, "user"))) {
                throw "the download was cancelled";
            }
            updates = { ...updates, [id]: "current" };
            tellChange();
            return true;
        },
        automaticImageUpdates: async () => isUpdatedAtNight,
        setAutomaticImageUpdates: async (automatic) => {
            isUpdatedAtNight = automatic;
        },
        onImageProgress: async (listener) => {
            progressListeners.push(listener);
        },
        addImage: async (name) => {
            isCheckCancelled = false;
            if (images.some(({ reference }) => reference === name)) {
                return { name: "alreadyListed", reference: name };
            }
            return REFUSED_IMAGES[name] ?? check(name);
        },
        cancelImageCheck: async () => {
            isCheckCancelled = true;
            running = running.filter(({ pulledFor }) => pulledFor !== "check");
            tellProgress();
        },
        removeAddedImage: async (reference) => {
            changeList(images.filter((one) => one.reference !== reference));
        },
        onSuggestedImages: async (listener) => {
            tellSuggestions = listener;
        },
    };
}
