import type {
    CachedImage,
    CatalogueImage,
    ImageAddition,
    ImageProblem,
    ImagePulls,
    ImageUpdate,
} from "../../src/api";
import { ALSO_READY, LINKS, READY } from "./repositories";
import { ago, DAY, MINUTE } from "./times";

export const ENGINE = "orbstack";
export const DEFAULT_IMAGE = "ghcr.io/catthehacker/ubuntu:act-24.04";

const PYTHON = "python:3";
const NODE = "node:lts";
const GO = "golang:1";
const RUBY = "ruby:4";

/** One for every state. In the app, an image is `unknown` only while no engine answers, and then all are. */
export const IMAGES: CatalogueImage[] = [
    {
        title: "General use",
        reference: DEFAULT_IMAGE,
        downloadSize: 567_700_000,
        presence: "own",
    },
    { title: "Python", reference: PYTHON, downloadSize: 408_600_000, presence: "missing" },
    { title: "Node.js", reference: NODE, downloadSize: 435_900_000, presence: "missing" },
    { title: "Go", reference: GO, downloadSize: 309_300_000, presence: "missing" },
    { title: "Ruby", reference: RUBY, downloadSize: 419_900_000, presence: "own" },
    { title: "PHP", reference: "php:8-cli", downloadSize: 180_100_000, presence: "unknown" },
    {
        title: "Java",
        reference: "maven:3-eclipse-temurin-25",
        downloadSize: 189_300_000,
        presence: "missing",
    },
    { title: "Rust", reference: "rust:1", downloadSize: 559_700_000, presence: "foreign" },
    {
        title: null,
        reference: "ghcr.io/octo-org/mobile-ci:3",
        downloadSize: null,
        presence: "missing",
    },
];

/** An image that nobody knows, such as one that the user added. */
export const UNKNOWN_SIZE = 240_000_000;

const unfit = (problem: ImageProblem): ImageAddition => ({ name: "unfit", problem });

/** How the check of these images ends. Every other one is added. */
export const REFUSED_IMAGES: Record<string, ImageAddition> = {
    "ubuntu:24.04": unfit("noCurl"),
    "nginx:alpine": unfit("runnerDoesNotStart"),
    "octo-org/private": {
        name: "refused",
        reason: "octo-org/private:latest doesn't exist, or needs a login to docker.io. Run `docker login docker.io`.",
    },
};

/** These stand still, so that there is time to look at them. */
export const PULLS: ImagePulls = {
    running: [
        {
            id: 1,
            engine: ENGINE,
            reference: PYTHON,
            pulledFor: "user",
            progress: {
                name: "downloading",
                received: 163_000_000,
                total: 408_600_000,
                isEstimate: true,
            },
        },
        {
            id: 2,
            engine: ENGINE,
            reference: NODE,
            pulledFor: "job",
            progress: { name: "unpacking" },
        },
    ],
    failures: [{ engine: ENGINE, reference: GO, error: "no space left on device" }],
};

/** Who uses the images that Backyard downloaded. The others weren't used yet. */
export const USES: Record<string, Pick<CachedImage, "chosenFor" | "ranFor" | "lastUsed">> = {
    [DEFAULT_IMAGE]: {
        chosenFor: LINKS.flatMap(({ repositories }) => repositories),
        ranFor: [],
        lastUsed: ago(2 * MINUTE),
    },
    [RUBY]: { chosenFor: [], ranFor: [ALSO_READY], lastUsed: ago(12 * DAY) },
};

/** What the registries say. Every other image is up to date. */
export const UPDATES: Record<string, ImageUpdate["state"]> = {
    [DEFAULT_IMAGE]: "available",
    [RUBY]: "unknown",
};

/** So this image can't be deleted. */
export const JOBS_IN_DEFAULT_IMAGE = [{ name: "test", repository: READY }];
