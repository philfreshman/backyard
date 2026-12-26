import type { SavedLogs, SavedLogsApi } from "../../api";
import { actionButton, paragraph } from "../../shared/controls";
import { element, setText } from "../../shared/dom";
import { ErrorLine } from "../../shared/error-line";
import { formatBytes } from "../../shared/format-bytes";

const INTRODUCTION =
    "Backyard keeps the log of each job on this machine, so you can read and search it later, also without an internet connection. Logs are never sent to the Backyard server.";
const QUESTION =
    "Delete the logs of all jobs that are over? This can't be undone. Running jobs aren't affected.";

const BYTES_PER_MB = 1_000_000;

/** The card that says how long logs stay, and that deletes them. */
export class SavedLogsCard {
    private readonly title = element("h2", "", "Saved logs");
    private readonly days = element("select", "");
    private readonly limit = paragraph("", "hint");
    private readonly size = paragraph("", "hint");
    private readonly error = new ErrorLine();
    private readonly deleteButton = actionButton("Delete all saved logs", () => this.ask(true));
    private readonly keepButton = actionButton("Keep them", () => this.cancel());
    private readonly question = element("div", "saved-logs-question");
    private savedDays = 0;
    private hasLogs = false;

    constructor(
        card: HTMLElement,
        private readonly api: SavedLogsApi,
    ) {
        // Only for the focus to land on when the button that had it is gone.
        this.title.tabIndex = -1;
        this.size.setAttribute("role", "status");
        this.days.addEventListener("change", () => void this.saveDays());
        const label = element("label", "saved-logs-days", "Keep logs for");
        label.append(this.days);
        const answers = element("div", "actions");
        answers.append(
            actionButton("Delete them", () => void this.deleteAll()),
            this.keepButton,
        );
        this.question.append(paragraph(QUESTION), answers);
        card.replaceChildren(
            this.title,
            paragraph(INTRODUCTION, "hint"),
            label,
            this.limit,
            this.size,
            this.deleteButton,
            this.question,
            this.error.element,
        );
        this.ask(false);
    }

    setShown(isShown: boolean): void {
        this.ask(false);
        if (isShown) void this.attempt(async () => {});
    }

    private async saveDays(): Promise<void> {
        await this.attempt(() => this.api.setLogDays(Number(this.days.value)));
    }

    private async deleteAll(): Promise<void> {
        await this.attempt(() => this.api.deleteSavedLogs());
        this.ask(false);
        this.title.focus();
    }

    private cancel(): void {
        this.ask(false);
        this.deleteButton.focus();
    }

    private ask(isAsking: boolean): void {
        this.question.hidden = !isAsking;
        this.deleteButton.hidden = isAsking || !this.hasLogs;
        // The answer that does no harm.
        if (isAsking) this.keepButton.focus();
    }

    /** Does something and shows what is saved afterwards, also if it failed. */
    private async attempt(action: () => Promise<void>): Promise<void> {
        this.error.clear();
        try {
            await action();
        } catch (failure) {
            this.error.show(failure);
        }
        try {
            this.show(await this.api.savedLogs());
        } catch (failure) {
            this.days.value = String(this.savedDays);
            this.error.show(failure);
        }
    }

    private show({ days, choices, maxBytes, size }: SavedLogs): void {
        this.savedDays = days;
        const offered = choices.includes(days) ? choices : [...choices, days];
        this.days.replaceChildren(...offered.map(dayOption));
        this.days.value = String(days);
        this.limit.textContent = `Older logs are deleted, also right after you choose fewer days. If all logs together take more than ${maxBytes / BYTES_PER_MB} MB, the oldest go first.`;
        setText(this.size, sizeText(size));
        this.hasLogs = size.logs > 0;
        if (this.question.hidden) this.deleteButton.hidden = !this.hasLogs;
    }
}

function dayOption(days: number): HTMLOptionElement {
    const option = element("option", "", days === 1 ? "1 day" : `${days} days`);
    option.value = String(days);
    return option;
}

function sizeText({ logs, bytes }: SavedLogs["size"]): string {
    if (logs === 0) return "No logs saved";
    return `${logs === 1 ? "1 log" : `${logs} logs`} saved, ${formatBytes(bytes)}`;
}
