import type { CatalogueImage, ImagePulls } from "../../src/api";

export const ENGINE = "orbstack";
export const DEFAULT_IMAGE = "ghcr.io/catthehacker/ubuntu:act-24.04";

const PYTHON = "python:3";
const NODE = "node:lts";
const GO = "golang:1";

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
    { title: "Ruby", reference: "ruby:4", downloadSize: 419_900_000, presence: "own" },
    { title: "PHP", reference: "php:8-cli", downloadSize: 180_100_000, presence: "unknown" },
    {
        title: "Java",
        reference: "maven:3-eclipse-temurin-25",
        downloadSize: 189_300_000,
        presence: "missing",
    },
    { title: "Rust", reference: "rust:1", downloadSize: 559_700_000, presence: "foreign" },
];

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
