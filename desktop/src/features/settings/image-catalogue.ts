import type {
    CatalogueImage,
    EngineApi,
    ImageCatalogue,
    ImagePull,
    ImagePulls,
    ImageUpdate,
    TightDownload,
} from "../../api";
import { element, setText } from "../../shared/dom";
import { aboutSize, downloaded, showProgress } from "../../shared/image-progress";
import { oneAtATime } from "../../shared/one-at-a-time";
import { type ImageList, UPDATE_AVAILABLE } from "./image-updates";
import { DownloadWarnings, type TightDownloadApi, TightDownloadQuestion } from "./tight-download";

type CatalogueApi = Pick<
    EngineApi,
    | "imageCatalogue"
    | "imagePulls"
    | "downloadImage"
    | "cancelImageDownload"
    | "onImageProgress"
    | "removeAddedImage"
> &
    TightDownloadApi;

/** What a row shows of its image. */
interface RowState {
    image: CatalogueImage;
    pull: ImagePull | undefined;
    /** The user asked for the download, and it hasn't begun yet. */
    isStarting: boolean;
    /** The registry has a newer version. Only shown for an image that Backyard downloaded. */
    hasUpdate: boolean;
    error: string | undefined;
}

/** Lists the images that Backyard offers and those that the user added, and downloads them. */
export function mountCatalogue(root: HTMLElement, api: CatalogueApi): ImageList {
    const problem = element("p", "error");
    problem.setAttribute("role", "alert");
    problem.hidden = true;
    const list = element("ul", "catalogue-images");
    list.setAttribute("aria-label", "Images for jobs");
    // For the focus, once the row that had it is gone.
    list.tabIndex = -1;
    root.replaceChildren(problem, list);

    const rows = new Map<string, Row>();
    const warnings = new DownloadWarnings(api);
    const starting = new Set<string>();
    /** Why a download couldn't even begin, and on which engine that was. */
    const refused = new Map<string, { engine: string | null; error: string }>();
    let catalogue: ImageCatalogue | undefined;
    let pulls: ImagePulls = { running: [], failures: [] };
    let isCatalogueOld = true;
    /** The names of the images that are outdated. */
    let outdated = new Set<string>();

    const showProblem = (text: string | null) => {
        problem.hidden = text === null;
        setText(problem, text ?? "");
    };
    /** While the engine doesn't answer, nobody knows which one a download is on. */
    const isHere = (on: { engine: string | null }) =>
        catalogue?.problem !== null || on.engine === catalogue.engine;
    const show = () => {
        if (!catalogue) return;
        const { images } = catalogue;
        showProblem(catalogue.problem && `No container engine answers: ${catalogue.problem}`);
        dropRowsExcept(new Set(images.map(({ reference }) => reference)));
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
                hasUpdate: outdated.has(image.reference),
                error: refusal && isHere(refusal) ? refusal.error : failure,
            });
        }
    };
    const rowOf = (reference: string): Row => {
        let row = rows.get(reference);
        if (!row) {
            row = new Row(download, cancel, remove);
            rows.set(reference, row);
            list.append(row.node);
        }
        return row;
    };
    const dropRowsExcept = (listed: Set<string>) => {
        for (const [reference, { node }] of rows) {
            if (listed.has(reference)) continue;
            if (node.contains(document.activeElement)) list.focus();
            node.remove();
            rows.delete(reference);
        }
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
                const answer = await api.imageCatalogue();
                // Asked for again meanwhile, for example for another engine.
                if (isCatalogueOld) return;
                const engineBefore = catalogue?.engine;
                catalogue = answer;
                // Another engine has its own space.
                if (answer.engine !== engineBefore) closeQuestions();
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
    const closeQuestions = () => {
        for (const row of rows.values()) row.closeQuestion();
    };
    const refreshAll = () => {
        isCatalogueOld = true;
        refresh();
    };

    const download = async (reference: string) => {
        starting.add(reference);
        refused.delete(reference);
        show();
        const clickedOn = { engine: catalogue?.engine ?? null };
        const warning = await warnings.before([reference]);
        starting.delete(reference);
        show();
        // Meanwhile a job can have asked for the image, or the user chosen another engine.
        const row = rows.get(reference);
        if (!row?.offersDownload || !isHere(clickedOn)) return;
        if (warning === null) startDownload(reference);
        else row.ask(warning, () => startDownload(reference));
    };
    const startDownload = (reference: string) => {
        starting.add(reference);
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
    const remove = (reference: string) => {
        api.removeAddedImage(reference).then(refreshAll, (error: unknown) =>
            showProblem(`Could not remove ${reference} from the list: ${String(error)}`),
        );
    };

    api.onImageProgress(refresh).catch((error: unknown) => showProblem(String(error)));
    return {
        refresh: refreshAll,
        showUpdates: (updates: ImageUpdate[]) => {
            const available = updates.filter(({ state }) => state === "available");
            outdated = new Set(available.map(({ reference }) => reference));
            show();
        },
        maximumChanged: () => {
            warnings.maximumChanged();
            closeQuestions();
        },
    };
}

/** One image. It stays the same element, so that the keyboard focus stays on its button. */
class Row {
    readonly node = element("li", "catalogue-image");
    private readonly title = element("span", "catalogue-title");
    private readonly reference = element("code", "");
    private readonly state = element("span", "hint");
    private readonly button = element("button", "secondary");
    private readonly removeButton = element("button", "secondary", "Remove from list");
    private readonly bar = element("progress", "");
    private readonly error = element("p", "catalogue-error");
    private readonly question = new TightDownloadQuestion(this.node, "Download", this.button);
    private press = () => {};
    /** Whether the image is missing, and nobody downloads it. */
    offersDownload = false;

    constructor(
        private readonly download: (reference: string) => void,
        private readonly cancel: (id: number) => void,
        remove: (reference: string) => void,
    ) {
        this.button.type = "button";
        this.button.addEventListener("click", () => this.press());
        this.removeButton.type = "button";
        this.removeButton.addEventListener("click", () => remove(this.reference.textContent));
        this.error.setAttribute("role", "alert");
        // For the focus, once the button is gone.
        this.node.tabIndex = -1;
        const text = element("div", "catalogue-text");
        text.append(this.title, this.reference, this.state);
        const buttons = element("div", "catalogue-buttons");
        buttons.append(this.button, this.removeButton);
        this.node.append(text, buttons, this.question.node, this.bar, this.error);
    }

    /** Before a download that may not fit. */
    ask(warning: TightDownload, goOn: () => void): void {
        this.question.ask(warning, goOn);
    }

    closeQuestion(): void {
        this.question.close();
    }

    show(state: RowState): void {
        const { image, pull, isStarting, error } = state;
        this.node.dataset.catalogueImage = image.reference;
        this.node.dataset.state = stateName(state);
        this.title.textContent = nameOf(image);
        this.reference.textContent = image.reference;
        this.reference.hidden = image.title === null;
        this.state.textContent = stateText(state);
        this.bar.setAttribute("aria-label", `Download of ${nameOf(image)}`);
        this.bar.hidden = !pull;
        if (pull) showProgress(this.bar, pull.progress, image.downloadSize !== null);
        this.offersDownload = pull === undefined && !isStarting && isMissing(image);
        // An old failure says nothing about an image that is there by now.
        const isFailed = this.offersDownload && error;
        setText(this.error, isFailed ? `The download failed: ${error}` : "");
        this.showButton(state);
        this.showRemoveButton(state);
        // Somebody else began the download, or the image is there by now.
        if (!this.offersDownload) this.question.close();
    }

    private showButton({ image, pull, isStarting }: RowState): void {
        const isUseful = pull ? pull.pulledFor === "user" : isMissing(image);
        this.setShown(this.button, isUseful);
        this.button.textContent = pull ? "Cancel" : "Download";
        this.button.setAttribute(
            "aria-label",
            pull ? `Cancel the download of ${nameOf(image)}` : `Download ${nameOf(image)}`,
        );
        // Not `disabled`, which would take the focus away while the download begins.
        const isWaiting = !pull && (isStarting || image.presence === "unknown");
        this.button.setAttribute("aria-disabled", String(isWaiting));
        this.press = () => {
            if (pull) this.cancel(pull.id);
            else if (!isWaiting) this.download(image.reference);
        };
    }

    private showRemoveButton({ image, pull, isStarting }: RowState): void {
        // Without its row, nobody could cancel the download.
        this.setShown(this.removeButton, image.title === null && !pull && !isStarting);
        this.removeButton.setAttribute("aria-label", `Remove ${nameOf(image)} from the list`);
    }

    private setShown(button: HTMLButtonElement, isShown: boolean): void {
        if (!isShown && document.activeElement === button) this.node.focus();
        button.hidden = !isShown;
    }
}

const nameOf = (image: CatalogueImage) => image.title ?? image.reference;

/** As far as anybody knows. */
const isMissing = (image: CatalogueImage) =>
    image.presence === "missing" || image.presence === "unknown";

function stateName({ image, pull, isStarting }: RowState): string {
    return pull || isStarting ? "downloading" : image.presence;
}

const PULLED_FOR = {
    user: "Downloading",
    job: "Downloading for a job",
    guide: "Downloading for the setup guide",
    check: "Downloading for the check",
    night: "Downloading the nightly update",
} as const;

function stateText({ image, pull, isStarting, hasUpdate }: RowState): string {
    if (pull) {
        const { progress } = pull;
        const step =
            progress.name === "downloading"
                ? downloaded(progress, image.downloadSize !== null)
                : "unpacking";
        return `${PULLED_FOR[pull.pulledFor]} · ${step}`;
    }
    const size = image.downloadSize === null ? null : aboutSize(image.downloadSize);
    const withSize = (text: string) => (size === null ? text : `${text} · ${size}`);
    if (isStarting) return withSize("Downloading");
    switch (image.presence) {
        case "own":
            return hasUpdate ? `Ready to use · ${UPDATE_AVAILABLE}` : "Ready to use";
        case "foreign":
            return "Ready to use · yours, so Backyard never removes it";
        case "missing":
            return withSize("Not downloaded");
        case "unknown":
            return size === null ? "Added by you" : `Download of ${size}`;
    }
}
