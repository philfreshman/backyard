import type { UpdateApi, UpdateView } from "../../api";
import { actionButton, paragraph } from "../../shared/controls";
import { element, required } from "../../shared/dom";
import {
    bannerText,
    problemText,
    statusText,
    type UpdateAction,
    updateActions,
} from "./update-texts";

const HINT_ID = "automatic-updates-hint";

/** The card in Settings about updates of the app itself. */
export class UpdateSettings {
    private readonly title = element("h2", "", "Updates");
    private readonly version = paragraph("", "hint");
    private readonly automatic = element("input", "");
    private readonly automaticChoice = element("div", "update-automatic");
    private readonly status = paragraph("");
    private readonly problem = paragraph("", "error");
    private readonly notesTitle = element("h3", "");
    private readonly notesText = element("div", "update-notes-text");
    private readonly notes = element("div", "update-notes");
    private readonly failure = paragraph("", "error");
    private readonly buttons: Record<UpdateAction, HTMLButtonElement>;
    private isAutomatic = true;

    constructor(
        private readonly card: HTMLElement,
        private readonly api: UpdateApi,
    ) {
        // Only for the focus to land on.
        this.title.tabIndex = -1;
        this.status.setAttribute("role", "status");
        this.problem.setAttribute("role", "status");
        this.failure.setAttribute("role", "alert");
        this.failure.hidden = true;
        this.buttons = {
            install: this.button("Update now", () => api.installUpdate(), "primary"),
            retry: this.button("Try again", () => api.installUpdate(), "primary"),
            keepTakingRuns: this.button("Keep taking jobs", () => api.keepTakingRuns()),
            notNow: this.button("Not now", () => api.keepTakingRuns()),
            check: this.button("Check now", () => api.checkForUpdates()),
            download: this.button("Open downloads on GitHub", () => api.openReleasesPage()),
        };
        this.buildAutomaticChoice();
        this.notes.append(this.notesTitle, this.notesText);
        const actions = element("div", "actions");
        actions.append(...Object.values(this.buttons));
        card.hidden = true;
        card.replaceChildren(
            this.title,
            this.version,
            this.status,
            this.problem,
            actions,
            this.failure,
            this.notes,
            this.automaticChoice,
        );
    }

    show(view: UpdateView): void {
        const focused = document.activeElement;
        this.card.hidden = false;
        setText(this.version, `Version ${view.currentVersion}`);
        setText(this.status, statusText(view));
        setText(this.problem, view.problem ? problemText(view.problem, view.automatic) : "");
        this.isAutomatic = view.automatic;
        this.automatic.checked = view.automatic;
        this.automaticChoice.hidden = view.phase.state === "off" || view.byHand;
        this.showNotes(view.offer);
        const actions = updateActions(view);
        for (const [action, button] of Object.entries(this.buttons)) {
            button.hidden = !actions.includes(action as UpdateAction);
        }
        if (focused instanceof HTMLElement && this.card.contains(focused) && isHidden(focused)) {
            this.focus();
        }
    }

    focus(): void {
        this.title.focus();
    }

    private showNotes(offer: UpdateView["offer"]): void {
        this.notes.hidden = !offer?.notes;
        if (!offer) return;
        setText(this.notesTitle, `What changed in ${offer.version}`);
        setText(this.notesText, offer.notes);
    }

    private buildAutomaticChoice(): void {
        this.automatic.type = "checkbox";
        this.automatic.id = "automatic-updates";
        this.automatic.setAttribute("aria-describedby", HINT_ID);
        this.automatic.addEventListener("change", () => void this.saveAutomatic());
        const label = element("label", "", "Install updates automatically");
        label.htmlFor = this.automatic.id;
        const hint = paragraph(
            "Backyard never stops a job for an update. When this is off, it only tells you about new versions.",
            "hint",
        );
        hint.id = HINT_ID;
        this.automaticChoice.append(this.automatic, label, hint);
    }

    private async saveAutomatic(): Promise<void> {
        const wanted = this.automatic.checked;
        await this.attempt(async () => {
            await this.api.setAutomaticUpdates(wanted);
            this.isAutomatic = wanted;
        });
        this.automatic.checked = this.isAutomatic;
    }

    private button(
        label: string,
        action: () => Promise<void>,
        className: "primary" | "secondary" = "secondary",
    ): HTMLButtonElement {
        return actionButton(label, () => void this.attempt(action), className);
    }

    private async attempt(action: () => Promise<void>): Promise<void> {
        this.failure.hidden = true;
        try {
            await action();
        } catch (error) {
            this.failure.textContent = `That didn't work: ${String(error)}`;
            this.failure.hidden = false;
        }
    }
}

/** Shows updates in Settings, and on the dashboard if they need attention. */
export async function followUpdates(
    root: HTMLElement,
    api: UpdateApi,
    openSettings: () => void,
): Promise<void> {
    const settings = new UpdateSettings(required(root, "[data-updates]"), api);
    const banner = required(root, "[data-update-banner]");
    const bannerLine = required(banner, "p");
    required(banner, "button").addEventListener("click", () => {
        openSettings();
        settings.focus();
    });
    const show = (view: UpdateView) => {
        settings.show(view);
        const text = bannerText(view);
        banner.hidden = text === null;
        setText(bannerLine, text ?? "");
    };
    await api.onUpdate(show);
    show(await api.updateState());
}

/** Screen readers read a status again whenever it is written, even if it says the same. */
function setText(node: HTMLElement, text: string): void {
    if (node.textContent !== text) node.textContent = text;
}

const isHidden = (node: HTMLElement) => node.closest("[hidden]") !== null;
