import type { CatalogueImage, EngineApi, ImageCatalogue, ImagePull, ImagePulls } from "./api";
import { element } from "./dom";
import { megabytes, showProgress } from "./image-progress";
import { oneAtATime } from "./one-at-a-time";

type CatalogueApi = Pick<
    EngineApi,
    "imageCatalogue" | "imagePulls" | "downloadImage" | "cancelImageDownload" | "onImageProgress"
>;

/** What a row shows of its image. */
interface RowState {
    image: CatalogueImage;
    pull: ImagePull | undefined;
    /** The user asked for the download, and it hasn't begun yet. */
    isStarting: boolean;
    error: string | undefined;
}

/**
 * Lists the images that Backyard offers, and downloads them. Returns how to look again at what is on
 * the engine.
 */
export function mountCatalogue(root: HTMLElement, api: CatalogueApi): () => void {
    const problem = element("p", "error");
    problem.setAttribute("role", "alert");
    problem.hidden = true;
    const list = element("ul", "catalogue-images");
    root.replaceChildren(problem, list);

    const rows = new Map<string, Row>();
    const starting = new Set<string>();
    /** Why a download couldn't even begin, and on which engine that was. */
    const refused = new Map<string, { engine: string | null; error: string }>();
    let catalogue: ImageCatalogue | undefined;
    let pulls: ImagePulls = { running: [], failures: [] };
    let isCatalogueOld = true;

    const showProblem = (text: string | null) => {
        problem.hidden = text === null;
        // Setting the same text again would make a screen reader repeat it.
        if (problem.textContent !== (text ?? "")) problem.textContent = text;
    };
    const show = () => {
        if (!catalogue) return;
        const { engine, images } = catalogue;
        // While the engine doesn't answer, nobody knows which one a download is on.
        const isHere = (on: { engine: string | null }) =>
            catalogue?.problem !== null || on.engine === engine;
        showProblem(catalogue.problem && `No container engine answers: ${catalogue.problem}`);
        for (const image of images) {
            const isThisOne = (one: { engine: string | null; reference: string }) =>
                one.reference === image.reference && isHere(one);
            // The one that can be cancelled, if a job needs the same image.
            const running = pulls.running.filter(isThisOne);
            const pull = running.find((one) => one.pulledFor === "user") ?? running[0];
            const failure = pulls.failures.find(isThisOne)?.error;
            const refusal = refused.get(image.reference);
            rowOf(image.reference).show({
                image,
                pull,
                isStarting: starting.has(image.reference),
                error: refusal && isHere(refusal) ? refusal.error : failure,
            });
        }
    };
    const rowOf = (reference: string): Row => {
        let row = rows.get(reference);
        if (!row) {
            row = new Row(download, cancel);
            rows.set(reference, row);
            list.append(row.node);
        }
        return row;
    };

    const refresh = oneAtATime(async () => {
        try {
            const next = await api.imagePulls();
            // A download that is over changed what is on the engine. Both are shown together:
            // otherwise the image would look as if it were missing in between.
            const isOver = pulls.running.some(
                (old) => !next.running.some((one) => one.id === old.id),
            );
            if (isOver || isCatalogueOld) {
                isCatalogueOld = false;
                catalogue = await api.imageCatalogue();
            }
            pulls = next;
            // From now on the download itself tells how it goes, and on which engine.
            for (const pull of next.running) {
                if (pull.pulledFor === "user") starting.delete(pull.reference);
            }
            show();
        } catch (error) {
            isCatalogueOld = true;
            showProblem(`Could not read the images: ${String(error)}`);
        }
    });
    const refreshAll = () => {
        isCatalogueOld = true;
        refresh();
    };

    const download = (reference: string) => {
        starting.add(reference);
        refused.delete(reference);
        show();
        api.downloadImage(reference)
            .catch((error: unknown) => {
                const engine = catalogue?.engine ?? null;
                refused.set(reference, { engine, error: String(error) });
            })
            .finally(() => {
                starting.delete(reference);
                refreshAll();
            });
    };
    const cancel = (id: number) => {
        api.cancelImageDownload(id).catch((error: unknown) =>
            showProblem(`Could not cancel the download: ${String(error)}`),
        );
    };

    api.onImageProgress(refresh).catch((error: unknown) => showProblem(String(error)));
    return refreshAll;
}

/** One image. It stays the same element, so that the keyboard focus stays on its button. */
class Row {
    readonly node = element("li", "catalogue-image");
    private readonly title = element("span", "catalogue-title");
    private readonly reference = element("code", "");
    private readonly state = element("span", "hint");
    private readonly button = element("button", "secondary");
    private readonly bar = element("progress", "");
    private readonly error = element("p", "catalogue-error");
    private press = () => {};

    constructor(
        private readonly download: (reference: string) => void,
        private readonly cancel: (id: number) => void,
    ) {
        this.button.type = "button";
        this.button.addEventListener("click", () => this.press());
        this.error.setAttribute("role", "alert");
        // For the focus, once the button is gone.
        this.node.tabIndex = -1;
        const text = element("div", "catalogue-text");
        text.append(this.title, this.reference, this.state);
        this.node.append(text, this.button, this.bar, this.error);
    }

    show(state: RowState): void {
        const { image, pull, isStarting, error } = state;
        this.node.dataset.catalogueImage = image.reference;
        this.node.dataset.state = stateName(state);
        this.title.textContent = image.title;
        this.reference.textContent = image.reference;
        this.state.textContent = stateText(state);
        this.bar.setAttribute("aria-label", `Download of ${image.title}`);
        this.bar.hidden = !pull;
        if (pull) showProgress(this.bar, pull.progress);
        // An old failure says nothing about an image that is there by now.
        const isOld = pull !== undefined || isStarting || !isMissing(image);
        const failure = isOld || !error ? "" : `The download failed: ${error}`;
        if (this.error.textContent !== failure) this.error.textContent = failure;
        this.showButton(state);
    }

    private showButton({ image, pull, isStarting }: RowState): void {
        const isUseful = pull ? pull.pulledFor === "user" : isMissing(image);
        if (!isUseful && document.activeElement === this.button) this.node.focus();
        this.button.hidden = !isUseful;
        this.button.textContent = pull ? "Cancel" : "Download";
        this.button.setAttribute(
            "aria-label",
            pull ? `Cancel the download of ${image.title}` : `Download ${image.title}`,
        );
        // Not `disabled`, which would take the focus away while the download begins.
        const isWaiting = !pull && (isStarting || image.presence === "unknown");
        this.button.setAttribute("aria-disabled", String(isWaiting));
        this.press = () => {
            if (pull) this.cancel(pull.id);
            else if (!isWaiting) this.download(image.reference);
        };
    }
}

/** As far as anybody knows. */
const isMissing = (image: CatalogueImage) =>
    image.presence === "missing" || image.presence === "unknown";

function stateName({ image, pull, isStarting }: RowState): string {
    return pull || isStarting ? "downloading" : image.presence;
}

/** Sizes change with every new version of an image, so they are only shown roughly. */
const SIZE_STEP = 10_000_000;
const aboutSize = (bytes: number) =>
    `about ${megabytes(Math.round(bytes / SIZE_STEP) * SIZE_STEP)}`;

const PULLED_FOR = {
    user: "Downloading",
    job: "Downloading for a job",
    guide: "Downloading for the setup guide",
} as const;

function stateText({ image, pull, isStarting }: RowState): string {
    if (pull) {
        const { progress } = pull;
        const step =
            progress.name === "downloading"
                ? `${megabytes(progress.received)} of ${megabytes(progress.total)}`
                : "unpacking";
        return `${PULLED_FOR[pull.pulledFor]} · ${step}`;
    }
    const size = aboutSize(image.downloadSize);
    if (isStarting) return `Downloading · ${size}`;
    switch (image.presence) {
        case "own":
            return "Ready to use";
        case "foreign":
            return "Ready to use · yours, so Backyard never removes it";
        case "missing":
            return `Not downloaded · ${size}`;
        case "unknown":
            return `Download of ${size}`;
    }
}
