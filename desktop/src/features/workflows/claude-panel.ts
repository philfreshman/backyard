import type {
    ClaudeApi,
    ClaudePreview,
    ClaudeProposal,
    Handover,
    SetupAnswer,
    WorkflowChoice,
} from "../../api";
import { actionButton, paragraph } from "../../shared/controls";
import { element } from "../../shared/dom";
import { beforeAfterView } from "./before-after";
import {
    CHANGED_BEFORE_SENDING,
    failureText,
    LEFT_ALONE,
    NOT_INSTALLED,
    OFFER,
    PROPOSED,
    SECOND_TRY,
    SENT_BY_CLAUDE_CODE,
    WAITING,
    warnings,
    WHERE_IT_GOES,
} from "./claude-texts";
import { noteText } from "./workflow-texts";

const MAX_NOTE = 1000;

/** The form around the panel, which knows whether the ticks are still the same. */
export interface ClaudeHost {
    say(text: string): void;
    /** Runs one request at a time. */
    ask(waiting: string, request: (isCurrent: () => boolean) => Promise<void>): Promise<void>;
    handOver(request: () => Promise<Handover>): void;
    showOutdated(answer: SetupAnswer, before: string): void;
}

let lastId = 0;

/** Lets the user ask Claude for a change that the fixed rules can't make. */
export class ClaudePanel {
    readonly node = element("section", "claude");
    private readonly title = element("h3", "");
    private readonly note = element("textarea", "");
    private isWaiting = false;
    /** Notices when the page is drawn anew without this panel, as after another check. */
    private readonly page = new MutationObserver(() => {
        if (!this.node.isConnected) this.close();
    });

    constructor(
        private readonly choice: WorkflowChoice,
        private readonly api: ClaudeApi,
        private readonly host: ClaudeHost,
    ) {
        lastId += 1;
        this.title.id = `claude-title-${lastId}`;
        // Only for the focus to land on, so that what is new is read first.
        this.title.tabIndex = -1;
        this.node.setAttribute("aria-labelledby", this.title.id);
        this.note.id = `claude-note-${lastId}`;
        this.note.rows = 2;
        this.note.maxLength = MAX_NOTE;
        const look = actionButton("See what Claude would get", () => void this.preview());
        this.show("Ask Claude instead", [paragraph(OFFER), look]);
    }

    /** Ends a question that is still waiting, because the user does something else. */
    close(): void {
        if (!this.isWaiting) return;
        this.stopWaiting();
        this.cancel();
    }

    private stopWaiting(): void {
        this.isWaiting = false;
        this.page.disconnect();
    }

    private cancel(): void {
        this.api.cancelClaude().catch((error: unknown) => {
            this.host.say(`Claude Code could not be stopped: ${String(error)}`);
        });
    }

    private preview(): Promise<void> {
        return this.host.ask("Reading the file on GitHub…", async (isCurrent) => {
            try {
                const answer = await this.api.previewForClaude(this.choice);
                if (!isCurrent()) return;
                if ("outdated" in answer) {
                    this.host.showOutdated(answer.outdated, CHANGED_BEFORE_SENDING);
                    return;
                }
                this.host.say("");
                this.showPreview(answer.preview);
                this.title.focus();
            } catch (error) {
                if (isCurrent()) this.host.say(`Could not read the file: ${String(error)}`);
            }
        });
    }

    private showPreview(preview: ClaudePreview): void {
        if (!preview.isInstalled) {
            const again = actionButton("Look again", () => void this.preview());
            this.show("Claude Code is needed for this", [paragraph(NOT_INSTALLED), again]);
            return;
        }
        const label = element("label", "", "Add a note for Claude (optional)");
        label.htmlFor = this.note.id;
        const note = element("div", "claude-note");
        note.append(label, this.note);
        this.show("What Claude would get", [
            details(`The file ${this.choice.file} and the jobs you ticked`, preview.message),
            details("Backyard's rules, with the processor of this computer", preview.instructions),
            paragraph(SENT_BY_CLAUDE_CODE),
            note,
            paragraph(WHERE_IT_GOES),
            paragraph(SECOND_TRY),
            actionButton("Send to Claude", () => void this.send(preview), "primary"),
        ]);
    }

    private send(preview: ClaudePreview): Promise<void> {
        return this.host.ask(WAITING, async (isCurrent) => {
            const cancel = actionButton("Cancel", () => this.cancel());
            this.show("Claude is working on it", [cancel]);
            cancel.focus();
            this.isWaiting = true;
            this.page.observe(document, { childList: true, subtree: true });
            const { version } = preview;
            try {
                const answer = await this.api.askClaude(this.choice, version, this.note.value);
                this.stopWaiting();
                if (!isCurrent()) return;
                if ("proposed" in answer) this.showAnswer(answer.proposed);
                else if ("outdated" in answer)
                    this.host.showOutdated(answer.outdated, CHANGED_BEFORE_SENDING);
                else this.showFailure(preview, failureText(answer.failed));
            } catch (error) {
                this.stopWaiting();
                if (isCurrent()) this.showFailure(preview, `Nothing was sent: ${String(error)}`);
            }
        });
    }

    private showFailure(preview: ClaudePreview, text: string): void {
        this.showPreview(preview);
        this.host.say(text);
        // At the end of the panel, next to the note.
        this.node.querySelector<HTMLElement>("button.primary")?.focus();
    }

    private showAnswer({ id, reviewed, processor }: ClaudeProposal): void {
        const { proposal, changes, leftAlone, unsure } = reviewed;
        this.host.say(proposal ? PROPOSED : LEFT_ALONE);
        const reasons = [
            ...listed(
                "What changes",
                changes.map(({ job, what, why }) => jobItem(job, `${what} ${why}`)),
            ),
            ...listed(
                "What stays",
                leftAlone.map(({ job, why }) => jobItem(job, why)),
            ),
        ];
        if (!proposal || id === null) {
            const points = unsure.map((point) => element("li", "", point));
            this.show("Claude's answer", [...reasons, ...listed("Also worth knowing", points)]);
            this.title.focus();
            return;
        }
        const copy = actionButton(
            "Copy the new file and open GitHub",
            () => this.host.handOver(() => this.api.editClaudeProposalOnGithub(this.choice, id)),
            "primary",
        );
        const checks = [
            ...unsure.map((point) => element("li", "", point)),
            ...proposal.notes.map((note) => element("li", "", noteText(note))),
            ...warnings(processor).map((warning) => {
                const item = element("li", "", warning);
                item.dataset.warning = "";
                return item;
            }),
        ];
        this.show("Claude's proposal", [
            ...reasons,
            ...listed("Check this yourself", checks),
            copy,
            beforeAfterView(this.choice.file, proposal.rows),
        ]);
        this.title.focus();
    }

    private show(title: string, content: HTMLElement[]): void {
        this.title.textContent = title;
        this.node.replaceChildren(this.title, ...content);
    }
}

function details(summary: string, text: string): HTMLElement {
    const node = element("details", "claude-sent");
    const content = element("pre", "", text);
    // It scrolls, so the keyboard has to reach it.
    content.tabIndex = 0;
    node.append(element("summary", "", summary), content);
    return node;
}

function jobItem(job: string, text: string): HTMLElement {
    const item = element("li", "");
    item.append(element("code", "", job), `: ${text}`);
    return item;
}

function listed(title: string, items: HTMLElement[]): HTMLElement[] {
    if (items.length === 0) return [];
    const list = element("ul", "setup-notes");
    list.append(...items);
    return [element("h4", "", title), list];
}
