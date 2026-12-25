import type { ImageDownload } from "./api";

const BYTES_PER_MEGABYTE = 1_000_000;

export const megabytes = (bytes: number) => `${Math.round(bytes / BYTES_PER_MEGABYTE)} MB`;

/** Shows how far a download is. Nobody knows that while the image is being unpacked. */
export function showProgress(bar: HTMLProgressElement, image: ImageDownload): void {
    if (image.name === "downloading") {
        bar.max = image.total;
        bar.value = image.received;
    } else {
        bar.removeAttribute("value");
    }
}
