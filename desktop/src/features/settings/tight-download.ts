import type { SpaceLimitApi, TightDownload } from "../../api";
import { actionButton, focusFrom, paragraph } from "../../shared/controls";
import { element } from "../../shared/dom";
import { type DownloadVerb, tightDownloadText } from "./space-limit-texts";

export type TightDownloadApi = Pick<SpaceLimitApi, "tightDownload">;

/** Finds out what the user should know before a download. */
export class DownloadWarnings {
    /** Counts the changes of the maximum, so that an answer about an earlier one is noticed. */
    private changes = 0;

    constructor(private readonly api: TightDownloadApi) {}

    async before(names: string[]): Promise<TightDownload | null> {
        const { changes } = this;
        // Not knowing it is no reason to refuse a download.
        const warning = await this.api.tightDownload(names).catch(() => null);
        return changes === this.changes ? warning : this.before(names);
    }

    maximumChanged(): void {
        this.changes += 1;
    }
}

/** Asks in the row of an image whether to go on with a download that may not fit. */
export class TightDownloadQuestion {
    readonly node = element("div", "tight-download");

    constructor(
        private readonly row: HTMLElement,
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
        focusFrom(this.row, stop);
    }

    close(): void {
        if (this.node.contains(document.activeElement)) this.button.focus();
        this.node.hidden = true;
        this.node.replaceChildren();
    }
}
