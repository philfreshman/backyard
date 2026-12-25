import { vi } from "vitest";
import type { CatalogueImage, ImageCatalogue, ImagePull, ImagePulls } from "../../src/api";

export const image = (
    title: string,
    reference: string,
    downloadSize: number,
    presence: CatalogueImage["presence"] = "missing",
): CatalogueImage => ({ title, reference, downloadSize, presence });

/** The images that the app offers, on an engine where a test decides what happens. */
export class FakeImages {
    catalogue: ImageCatalogue = {
        images: [
            image("General use", "ghcr.io/catthehacker/ubuntu:act-24.04", 567_700_000, "own"),
            image("Python", "python:3", 408_600_000),
            image("Rust", "rust:1", 559_700_000, "foreign"),
        ],
        engine: "orbstack",
        problem: null,
    };
    pulls: ImagePulls = { running: [], failures: [] };
    imageCatalogue = vi.fn(async () => structuredClone(this.catalogue));
    imagePulls = vi.fn(async () => structuredClone(this.pulls));
    /** Lets `downloadImage` end. */
    endDownload: (error?: string) => void = () => {};
    downloadImage = vi.fn(
        (_reference: string) =>
            new Promise<void>((resolve, reject) => {
                this.endDownload = (error) => (error ? reject(error) : resolve());
            }),
    );
    cancelImageDownload = vi.fn(async (_id: number) => {});
    imageProgressListener?: () => void;
    async onImageProgress(listener: () => void) {
        this.imageProgressListener = listener;
    }

    setPresence(reference: string, presence: CatalogueImage["presence"]): void {
        const images = this.catalogue.images;
        this.catalogue.images = images.map((one) =>
            one.reference === reference ? { ...one, presence } : one,
        );
    }

    /** The engine reports how far the download is. */
    progress(pull: Partial<ImagePull> = {}): void {
        const running: ImagePull = {
            id: 1,
            engine: "orbstack",
            reference: "python:3",
            pulledFor: "user",
            progress: {
                name: "downloading",
                received: 100_000_000,
                total: 408_600_000,
                isEstimate: true,
            },
            ...pull,
        };
        const others = this.pulls.running.filter((one) => one.id !== running.id);
        this.pulls = { ...this.pulls, running: [...others, running] };
        this.imageProgressListener?.();
    }
}
