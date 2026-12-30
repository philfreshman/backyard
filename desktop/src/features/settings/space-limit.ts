import type { EngineApi, SpaceItem, SpaceLimit, SpaceLimitApi, SpaceUsage } from "../../api";
import { actionButton, paragraph, plainList } from "../../shared/controls";
import { element, setText } from "../../shared/dom";
import { ErrorLine } from "../../shared/error-line";
import { formatBytes } from "../../shared/format-bytes";
import { oneAtATime } from "../../shared/one-at-a-time";
import { itemName, maximumText, staysText, unknownSizesText } from "./space-limit-texts";

const INTRODUCTION =
    "Backyard can keep its images and caches on the container engine in use below a maximum. It then removes what was unused the longest. Your own images don't count, and they stay. What a job on this machine uses stays too, and so does what a run needs that was just approved. A later job downloads again what it then misses.";
const WHAT_COUNTS =
    "Images can share parts, and each one counts in full here, so all of them together can take up less than this. It is about the space in the container engine: Backyard can't tell whether macOS gets it back.";
const STARTING =
    "Backyard has just started, so it doesn't remove anything for this yet. It waits until it has run for 15 minutes.";
const LAST_USED_GOES_TOO =
    "What the last job used can go too, if it is still too much without what was unused for longer. With a small maximum, each job can have to download its image again.";
const LEAVES_NO_IMAGE =
    "After that, the next job has to download its image again, unless you have it yourself.";
const LOOKING = "Backyard is looking at what would go. The maximum isn't set yet.";
const CHANGED = "Something else would go by now, so nothing is saved yet. This is the new list.";

/** The select has only texts. */
const NO_LIMIT = "";

type SpaceApi = SpaceLimitApi & Pick<EngineApi, "onImagesChanged" | "onCachesChanged">;

/** The card that sets a maximum for images and caches, and says what goes next. */
export class SpaceLimitCard {
    private readonly maximum = element("select", "");
    private readonly used = paragraph("", "hint");
    private readonly next = element("div", "space-usage");
    private readonly question = element("div", "space-question");
    private readonly error = new ErrorLine();
    private saved: number | null = null;
    private isShown = false;
    /** Whether the user chose a maximum that isn't saved. Otherwise the list shows the saved one. */
    private isChoosing = false;
    private isSaving = false;
    /** Counts the choices of the user, so that the answer to an earlier one is noticed. */
    private choices = 0;

    constructor(
        private readonly card: HTMLElement,
        private readonly api: SpaceApi,
        private readonly maximumChanged: () => void,
    ) {
        this.used.setAttribute("role", "status");
        this.question.hidden = true;
        this.maximum.addEventListener("change", () => void this.choose());
        const label = element("label", "space-maximum", "Maximum for images and caches");
        label.append(this.maximum);
        card.replaceChildren(
            element("h2", "", "Disk space"),
            paragraph(INTRODUCTION, "hint"),
            label,
            this.question,
            this.used,
            this.next,
            paragraph(WHAT_COUNTS, "hint"),
            this.error.element,
        );
    }

    async listen(): Promise<void> {
        await this.api.onImagesChanged(this.refresh);
        await this.api.onCachesChanged(this.refresh);
    }

    setShown(isShown: boolean): void {
        const isLeft = this.isShown && !isShown;
        this.isShown = isShown;
        // Nobody can take back what is being saved. How that ends is there when the user comes back.
        if (isLeft && !this.isSaving) {
            this.error.clear();
            this.forgetChoice();
        }
        this.refresh();
    }

    private readonly refresh = oneAtATime(async (isOutdated) => {
        if (!this.isShown) return;
        try {
            const limit = await this.api.spaceLimit();
            if (!isOutdated()) this.show(limit);
        } catch (failure) {
            setText(this.used, `Could not read the maximum: ${String(failure)}`);
        }
    });

    private async choose(): Promise<void> {
        const maximum = this.maximum.value === NO_LIMIT ? null : Number(this.maximum.value);
        this.error.clear();
        this.closeQuestion();
        this.choices += 1;
        this.isChoosing = maximum !== this.saved;
        if (!this.isChoosing) return;
        if (maximum === null) return this.save(null, []);
        const choice = this.choices;
        this.showQuestion(paragraph(LOOKING));
        try {
            const usage = await this.api.previewMaxSpace(maximum);
            if (choice === this.choices) this.ask(maximum, usage);
        } catch (failure) {
            if (choice === this.choices) this.fail(failure);
        }
    }

    private async save(maximum: number | null, shown: SpaceItem[]): Promise<void> {
        const keys = shown.map(({ key }) => key);
        let toConfirm: SpaceUsage | null = null;
        this.setSaving(true);
        try {
            toConfirm = await this.api.setMaxSpace(maximum, keys);
            if (toConfirm === null) {
                this.saved = maximum;
                this.maximumChanged();
            }
        } catch (failure) {
            this.error.show(failure);
        }
        this.setSaving(false);
        if (maximum !== null && toConfirm !== null) {
            this.ask(maximum, toConfirm, CHANGED);
            return;
        }
        this.forgetChoice();
        this.focus(this.maximum);
        this.refresh();
    }

    /** One maximum at a time, so that the last one that the user chose is the one that holds. */
    private setSaving(isSaving: boolean): void {
        this.isSaving = isSaving;
        this.maximum.disabled = isSaving;
    }

    private ask(maximum: number, usage: SpaceUsage, note?: string): void {
        const consequence = `With this maximum, Backyard removes images and caches without asking again, to stay below ${maximumText(maximum)}.`;
        const keep = actionButton("Leave it as it is", () => {
            this.forgetChoice();
            this.maximum.focus();
        });
        const set = actionButton("Set this maximum", () => {
            if (this.isSaving) return;
            keep.remove();
            set.textContent = "Setting this maximum…";
            // Not `disabled`, which would take the focus away meanwhile.
            set.setAttribute("aria-disabled", "true");
            void this.save(maximum, usage.goes);
        });
        const answers = element("div", "actions");
        answers.append(set, keep);
        this.showQuestion(
            ...(note === undefined ? [] : [paragraph(note)]),
            paragraph(consequence),
            paragraph(LAST_USED_GOES_TOO),
            ...(isMet(usage) ? [paragraph("Nothing has to go now.")] : []),
            ...usageNodes(usage),
            answers,
        );
        // The answer that does no harm.
        this.focus(keep);
    }

    /** Not if the user went on to something else: an answer can take minutes. */
    private focus(control: HTMLElement): void {
        const { activeElement, body } = document;
        const isElsewhere = activeElement !== body && !this.card.contains(activeElement);
        if (!isElsewhere) control.focus();
    }

    private fail(failure: unknown): void {
        this.error.show(failure);
        this.forgetChoice();
    }

    /** Shows what is saved, and lets go of answers that are still to come. */
    private forgetChoice(): void {
        this.choices += 1;
        this.isChoosing = false;
        this.closeQuestion();
        this.maximum.value = String(this.saved ?? NO_LIMIT);
    }

    private showQuestion(...nodes: Node[]): void {
        this.question.replaceChildren(...nodes);
        this.question.hidden = false;
    }

    private closeQuestion(): void {
        this.question.hidden = true;
        this.question.replaceChildren();
    }

    private show({ maximum, choices, isStarting, usage, problem }: SpaceLimit): void {
        const chosen = this.maximum.value;
        this.saved = maximum;
        const isOffered = maximum === null || choices.includes(maximum);
        const offered = [null, ...choices, ...(isOffered ? [] : [maximum])];
        this.maximum.replaceChildren(...offered.map(maximumOption));
        this.maximum.value = this.isChoosing ? chosen : String(maximum ?? NO_LIMIT);
        setText(this.used, usage ? usedText(usage) : `Could not measure the space: ${problem}`);
        this.next.replaceChildren(
            ...(maximum !== null && isStarting ? [paragraph(STARTING, "hint")] : []),
            ...(maximum !== null && usage ? usageNodes(usage) : []),
            ...(usage && problem !== null
                ? [
                      paragraph(
                          `The last time that Backyard checked the maximum, something went wrong: ${problem}`,
                          "hint",
                      ),
                  ]
                : []),
        );
    }
}

function maximumOption(maximum: number | null): HTMLOptionElement {
    const option = element("option", "", maximumText(maximum));
    option.value = String(maximum ?? NO_LIMIT);
    return option;
}

/** Whether the maximum is met as it is. */
const isMet = ({ goes, stays }: SpaceUsage): boolean => goes.length === 0 && stays.length === 0;

function usedText({ used, unknownSizes }: SpaceUsage): string {
    const total = `Backyard's images and caches take up to ${formatBytes(used)}.`;
    return unknownSizes === 0 ? total : `${total} ${unknownSizesText(unknownSizes)}`;
}

/** What goes, what goes first later, and why too much stays. */
function usageNodes({ goes, firstInLine, stays, leavesNoImage }: SpaceUsage): HTMLElement[] {
    const nodes = [];
    if (goes.length > 0) {
        nodes.push(paragraph("This goes, in this order:"), itemList(goes));
    }
    if (leavesNoImage) nodes.push(paragraph(LEAVES_NO_IMAGE));
    if (firstInLine) {
        nodes.push(
            paragraph("This goes first as soon as there is too much:"),
            itemList([firstInLine]),
        );
    }
    if (stays.length > 0) {
        nodes.push(
            paragraph("The maximum can't be met, because this has to stay:"),
            itemList(stays),
        );
    }
    return nodes;
}

const itemList = (items: SpaceItem[]): HTMLElement => plainList("space-items", items.map(itemRow));

function itemRow(item: SpaceItem): HTMLElement {
    const row = element("li", "");
    const reason = item.stays === null ? "" : `: ${staysText(item.stays)}`;
    row.append(
        element("span", "", `${itemName(item)}${reason}`),
        element("span", "hint", formatBytes(item.size)),
    );
    return row;
}
