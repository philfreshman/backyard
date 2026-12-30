import type { SpaceLimitApi, TightDownload } from "../../api";
import { actionButton, paragraph } from "../../shared/controls";
import { element } from "../../shared/dom";
import { type DownloadVerb, tightDownloadText } from "./space-limit-texts";

export type TightDownloadApi = Pick<SpaceLimitApi, "tightDownload">;

/** What the user should know before the download. Not knowing it is no reason to refuse one. */
export const warningBefore = (
    api: TightDownloadApi,
    names: string[],
): Promise<TightDownload | null> => api.tightDownload(names).catch(() => null);

/** Asks in the row of an image whether to go on with a download that may not fit. */
export class TightDownloadQuestion {
    readonly node = element("div", "tight-download");

    constructor(
        private readonly verb: DownloadVerb,
        /** Gets the focus back. */
        private readonly button: HTMLElement,
    ) {
        this.close();
    }

    ask(download: TightDownload, goOn: () => void): void {
        const stop = actionButton(`Don't ${this.verb.toLowerCase()}`, () => this.close());
        const answers = element("div", "actions");
        const goOnButton = actionButton(`${this.verb} anyway`, () => {
            this.close();
            goOn();
        });
        answers.append(goOnButton, stop);
        this.node.replaceChildren(paragraph(tightDownloadText(this.verb, download)), answers);
        this.node.hidden = false;
        // The answer that does no harm.
        stop.focus();
    }

    close(): void {
        if (this.node.contains(document.activeElement)) this.button.focus();
        this.node.hidden = true;
        this.node.replaceChildren();
    }
}
