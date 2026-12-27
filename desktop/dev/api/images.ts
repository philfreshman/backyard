import type {
    CachedImage,
    CatalogueImage,
    EngineApi,
    ImageDeletion,
    ImagePull,
} from "../../src/api";
import { DEFAULT_IMAGE, ENGINE, IMAGES, JOBS_IN_DEFAULT_IMAGE, PULLS, USES } from "../data/images";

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
    | "onImageProgress"
>;

const DOWNLOAD_PARTS = 10;
const PART_MS = 400;
/** About how much bigger an image gets by unpacking it. */
const UNPACKED = 3;

const KEPT_DAYS = 90;
const NO_USE = { chosenFor: [], ranFor: [], lastUsed: null };

const wait = (duration: number) => new Promise((resolve) => setTimeout(resolve, duration));

const cachedImage = ({ reference, downloadSize }: CatalogueImage): CachedImage => ({
    id: reference,
    tags: [reference],
    size: downloadSize * UNPACKED,
    ...(USES[reference] ?? NO_USE),
});

const sizeOf = (images: CachedImage[]) => images.reduce((sum, { size }) => sum + size, 0);

/** The images of the engine. A download that the user starts goes on until it is there. */
export function imageApi(): ImageApi {
    let images = IMAGES;
    let { running, failures } = PULLS;
    let lastId = Math.max(...running.map(({ id }) => id));
    let tellProgress = () => {};
    let tellChange = () => {};

    const downloadedByApp = () =>
        images.filter(({ presence }) => presence === "own").map(cachedImage);
    const setPresence = (reference: string, presence: CatalogueImage["presence"]) => {
        images = images.map((one) => (one.reference === reference ? { ...one, presence } : one));
    };
    const show = (pull: ImagePull) => {
        running = [...running.filter(({ id }) => id !== pull.id), pull];
        tellProgress();
    };
    const end = (ended: number) => {
        running = running.filter(({ id }) => id !== ended);
        tellProgress();
    };

    const download = async ({ reference, downloadSize: total }: CatalogueImage) => {
        lastId += 1;
        const id = lastId;
        const pull = { id, engine: ENGINE, reference, pulledFor: "user" } as const;
        for (let part = 0; part < DOWNLOAD_PARTS; part += 1) {
            const received = (total * part) / DOWNLOAD_PARTS;
            show({
                ...pull,
                progress: { name: "downloading", received, total, isEstimate: false },
            });
            await wait(PART_MS);
            const isCancelled = !running.some((one) => one.id === id);
            if (isCancelled) return;
        }
        setPresence(reference, "own");
        end(id);
        tellChange();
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
            if (image) await download(image);
        },
        cancelImageDownload: async (id) => end(id),
        onImageProgress: async (listener) => {
            tellProgress = listener;
        },
    };
}
