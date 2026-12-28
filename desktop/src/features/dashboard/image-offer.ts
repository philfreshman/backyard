import type { SuggestedImage } from "../../api";
import { actionButton } from "../../shared/controls";
import { element } from "../../shared/dom";
import { LANGUAGE_NAMES } from "../workflows/starter-workflow";

/** What the page knows about offers, and does after a click on one. */
interface OfferControls {
    /** The image to offer right now; null if there is none. */
    offered(installationId: number, repository: string): SuggestedImage | null;
    /** Resolves to the saved value, or nothing if saving failed. */
    save(repository: string, image: string): Promise<string | undefined>;
    /** Resolves to whether the repository gets no more offers. */
    dismiss(repository: string): Promise<boolean>;
}

/** The offers in the list, each to use the image that fits a repository. */
export class ImageOffers {
    private offers: ImageOffer[] = [];

    constructor(private readonly controls: OfferControls) {}

    /** The offer for a repository whose image is in `field`. Hidden while there is none. */
    add(installationId: number, repository: string, field: HTMLInputElement): HTMLElement {
        const offer = new ImageOffer(installationId, repository, field, this.controls);
        this.offers.push(offer);
        return offer.element;
    }

    /** Shows what there is to offer now. */
    refresh(): void {
        for (const offer of this.offers) offer.refresh();
    }

    /** Forgets the offers of a list that is drawn again. */
    clear(): void {
        this.offers = [];
    }
}

class ImageOffer {
    readonly element = element("div", "image-offer");
    private shown: SuggestedImage | null = null;

    constructor(
        private readonly installationId: number,
        private readonly repository: string,
        private readonly field: HTMLInputElement,
        private readonly controls: OfferControls,
    ) {
        this.element.dataset.imageOffer = "";
        this.element.hidden = true;
        this.refresh();
    }

    refresh(): void {
        const image = this.controls.offered(this.installationId, this.repository);
        // Drawing it again would take the keyboard focus off its buttons, and this runs whenever
        // the check of any repository ends.
        if (image?.reference === this.shown?.reference) return;
        this.shown = image;
        this.element.hidden = image === null;
        this.element.replaceChildren(...(image === null ? [] : this.contentFor(image)));
    }

    private contentFor({ language, reference }: SuggestedImage): HTMLElement[] {
        const text = element("p", "");
        text.append(
            `This looks like a ${LANGUAGE_NAMES[language]} project. Use `,
            element("code", "", reference),
            " as its default image? It may lack tools that ",
            element("code", "", "ubuntu-latest"),
            " has.",
        );
        const use = actionButton("Use", () => void this.use(reference));
        use.ariaLabel = `Use ${reference} for ${this.repository}`;
        const dismiss = actionButton("Dismiss", () => void this.dismiss());
        dismiss.ariaLabel = `Dismiss ${reference} for ${this.repository}`;
        const actions = element("div", "actions");
        actions.append(use, dismiss);
        return [text, actions];
    }

    private async use(reference: string): Promise<void> {
        const saved = await this.controls.save(this.repository, reference);
        if (saved === undefined) return;
        this.field.value = saved;
        this.focusField();
    }

    private async dismiss(): Promise<void> {
        if (await this.controls.dismiss(this.repository)) this.focusField();
    }

    /** The pressed button is gone, and with it the place of the keyboard focus. */
    private focusField(): void {
        this.field.focus();
    }
}
