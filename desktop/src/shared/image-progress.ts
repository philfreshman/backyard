import type { ImageDownload } from "../api";

const BYTES_PER_MEGABYTE = 1_000_000;

const megabytes = (bytes: number) => `${Math.round(bytes / BYTES_PER_MEGABYTE)} MB`;

/** Sizes change with every new version of an image, so they are only shown roughly. */
const SIZE_STEP = 10_000_000;
export const aboutSize = (bytes: number) =>
    `about ${megabytes(Math.round(bytes / SIZE_STEP) * SIZE_STEP)}`;

/** What has arrived, and of how much. */
export function downloaded(image: Extract<ImageDownload, { name: "downloading" }>): string {
    const total = image.isEstimate ? aboutSize(image.total) : megabytes(image.total);
    return `${megabytes(image.received)} of ${total}`;
}

/** Shows how far a download is. Nobody knows that while the image is being unpacked. */
export function showProgress(bar: HTMLProgressElement, image: ImageDownload): void {
    if (image.name === "downloading") {
        bar.max = image.total;
        bar.value = image.received;
    } else {
        bar.removeAttribute("value");
    }
}
