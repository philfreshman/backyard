import type { LinkedInstallation } from "../../api";
import { element } from "../../shared/dom";
import type { WorkflowChecks } from "../workflows/workflows";
import type { ImageOffers } from "./image-offer";

const SUGGESTIONS_ID = "image-suggestions";

/** Per-repository default image: what is saved, the fallback, and how to save. */
export interface ImageControls {
    current(repository: string): string;
    placeholder: string;
    /** Resolves to the saved value, or nothing if saving failed. */
    save(repository: string, image: string | null): Promise<string | undefined>;
}

/** The images that the fields of the repositories suggest. */
export class ImageSuggestions {
    readonly element = element("datalist", "");

    constructor(images: string[]) {
        this.element.id = SUGGESTIONS_ID;
        this.show(images);
    }

    show(images: string[]): void {
        const options = images.map((image) => {
            const option = element("option", "");
            option.value = image;
            return option;
        });
        this.element.replaceChildren(...options);
    }
}

/** One card for each installation, with its repositories. */
export function linkList(
    installations: LinkedInstallation[],
    unlink: (installationId: number) => void,
    images: ImageControls,
    workflows: WorkflowChecks,
    offers: ImageOffers,
): HTMLElement[] {
    if (installations.length === 0) {
        const empty = element(
            "p",
            "empty",
            "No repositories linked yet. Link one to run its jobs here.",
        );
        empty.dataset.empty = "";
        return [empty];
    }
    return installations.map((installation) => {
        const card = element("article", "link");
        card.dataset.installation = String(installation.installationId);

        const repositories = element("ul", "repositories");
        for (const name of installation.repositories) {
            const panel = workflows.panel(installation.installationId, name);
            const offerFor = (field: HTMLInputElement) =>
                offers.add(installation.installationId, name, field);
            repositories.append(repositoryRow(name, images, offerFor, panel));
        }
        if (installation.repositories.length === 0) {
            repositories.append(element("li", "hint", "Repositories not loaded yet"));
        }

        const button = element("button", "secondary", "Unlink");
        button.type = "button";
        button.addEventListener("click", () => unlink(installation.installationId));

        const title = element("div", "hint", `Installation ${installation.installationId}`);
        card.append(title, repositories, button);
        return card;
    });
}

function repositoryRow(
    repository: string,
    images: ImageControls,
    offerFor: (field: HTMLInputElement) => HTMLElement,
    workflowPanel: HTMLElement,
): HTMLElement {
    const name = element("span", "repository-name", repository);
    name.dataset.repository = "";

    const input = element("input", "");
    input.type = "text";
    input.spellcheck = false;
    input.value = images.current(repository);
    input.placeholder = images.placeholder;
    input.setAttribute("list", SUGGESTIONS_ID);
    input.setAttribute("aria-label", `Default image for ${repository}`);
    input.dataset.imageFor = repository;

    const form = element("form", "image-form");
    form.append(input, element("button", "secondary", "Save"));
    form.addEventListener("submit", (event) => {
        event.preventDefault();
        const image = input.value.trim();
        images.save(repository, image === "" ? null : image).then((saved) => {
            if (saved !== undefined) input.value = saved;
        });
    });

    const row = element("li", "repository");
    row.append(name, form, offerFor(input), workflowPanel);
    return row;
}
