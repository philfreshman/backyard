import type { ImageDownload } from "./api";
import { element } from "./dom";
import { paragraph } from "./guide-parts";

const IMAGE_USE =
    "Jobs run in an Ubuntu image with the usual tools. Backyard downloads it once, about 590 MB, and it takes more space once unpacked.";
const BYTES_PER_MEGABYTE = 1_000_000;

const megabytes = (bytes: number) => `${Math.round(bytes / BYTES_PER_MEGABYTE)} MB`;

/** The default image's download, which goes on while the user is busy with the steps. */
export class ImageProgress {
    readonly node = element("section", "guide-image");
    private readonly text = paragraph("", "hint");
    private readonly bar = element("progress", "");

    constructor() {
        this.bar.setAttribute("aria-label", "Download of the image for your jobs");
        this.node.append(element("h2", "", "Image for your jobs"), this.text);
    }

    show(image: ImageDownload): void {
        this.text.textContent = imageText(image);
        if (image.name === "downloading") {
            this.bar.max = image.total;
            this.bar.value = image.received;
        } else {
            this.bar.removeAttribute("value");
        }
        if (image.name === "downloading" || image.name === "unpacking") this.node.append(this.bar);
        else this.bar.remove();
    }
}

function imageText(image: ImageDownload): string {
    switch (image.name) {
        case "notStarted":
            return `${IMAGE_USE} The download starts as soon as a container engine answers.`;
        case "downloading":
            return `${IMAGE_USE} You can go on meanwhile. Downloaded: ${megabytes(image.received)} of ${megabytes(image.total)}.`;
        case "unpacking":
            return "The image is downloaded and is being unpacked.";
        case "ready":
            return "The image is on this machine, so jobs start right away.";
        case "failed":
            return `The image could not be downloaded: ${image.error}. Backyard tries again by itself. What has arrived is usually kept.`;
    }
}
