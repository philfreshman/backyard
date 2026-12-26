import type { ProblemReport, ProblemReportApi, ReportPart } from "../../api";
import { actionButton, paragraph } from "../../shared/controls";
import { element } from "../../shared/dom";

const INTRODUCTION =
    "If something goes wrong, save a report and attach it to your bug report. It tells what Backyard did and what it runs on.";
const EXPLANATION =
    "This is exactly what the file will have. Untick what you want to leave out. Backyard sends nothing.";
const TAKEN_OUT =
    "Keys, tokens, sign-ins and your user name are taken out. Please read it once anyway: error messages can say things that Backyard doesn't know about.";

/** The card in Settings that shows a report and saves it as a file. */
export class ProblemReportCard {
    private readonly openButton = actionButton("Report a problem", () => void this.open());
    private readonly saveButton = actionButton("Save report", () => void this.save(), "primary");
    private readonly editor = element("div", "report");
    private readonly title = element("h3", "", "What goes into the report");
    private readonly hidesNames = checkbox("Hide repository names", () => this.showTexts());
    private readonly partList = element("div", "report-parts");
    private readonly status = paragraph("", "hint");
    private report: ProblemReport | null = null;
    private views: PartView[] = [];
    private isBusy = false;

    constructor(
        card: HTMLElement,
        private readonly api: ProblemReportApi,
    ) {
        // Only for the focus to land on.
        this.title.tabIndex = -1;
        this.status.setAttribute("role", "status");
        this.editor.hidden = true;
        const actions = element("div", "actions");
        actions.append(
            this.saveButton,
            actionButton("Cancel", () => this.close("")),
        );
        this.editor.append(
            this.title,
            paragraph(EXPLANATION, "hint"),
            this.hidesNames.label,
            this.partList,
            paragraph(TAKEN_OUT, "hint"),
            actions,
        );
        card.replaceChildren(
            element("h2", "", "Problem report"),
            paragraph(INTRODUCTION, "hint"),
            this.openButton,
            this.editor,
            this.status,
        );
    }

    private async open(): Promise<void> {
        await this.whileBusy("Putting the report together…", async () => {
            try {
                this.show(await this.api.prepareProblemReport());
            } catch (error) {
                this.status.textContent = `The report could not be put together: ${String(error)}`;
            }
        });
    }

    private show(report: ProblemReport): void {
        this.report = report;
        this.views = report.parts.map((part) => new PartView(part));
        this.partList.replaceChildren(...this.views.map((view) => view.element));
        this.hidesNames.input.checked = true;
        this.status.textContent = "";
        this.openButton.hidden = true;
        this.editor.hidden = false;
        this.showTexts();
        for (const view of this.views) view.scrollToEnd();
        this.title.focus();
    }

    private showTexts(): void {
        for (const view of this.views) view.showText(this.hidesNames.input.checked);
    }

    private async save(): Promise<void> {
        const parts = this.views.filter((view) => view.isIncluded).map((view) => view.part.id);
        if (!this.report) return;
        if (parts.length === 0) {
            this.status.textContent = "Choose at least one part.";
            return;
        }
        const choice = {
            id: this.report.id,
            parts,
            hideRepositories: this.hidesNames.input.checked,
        };
        // The window for saving doesn't block this one on every system, and the file has what was
        // chosen before it opened.
        this.editor.inert = true;
        await this.whileBusy("", async () => {
            try {
                const file = await this.api.saveProblemReport(choice);
                if (file === null) return;
                this.close(
                    `Saved as ${file}. Nothing was sent: attach the file to your bug report yourself.`,
                );
            } catch (error) {
                this.status.textContent = `The report was not saved: ${String(error)}`;
            }
        });
        this.editor.inert = false;
        // Being inert took the focus away from the button.
        if (this.report) this.saveButton.focus();
    }

    private close(status: string): void {
        this.report = null;
        this.views = [];
        this.partList.replaceChildren();
        this.editor.hidden = true;
        this.openButton.hidden = false;
        this.status.textContent = status;
        this.openButton.focus();
    }

    /** A second click must not start the same again. */
    private async whileBusy(status: string, action: () => Promise<void>): Promise<void> {
        if (this.isBusy) return;
        this.isBusy = true;
        this.status.textContent = status;
        await action();
        this.isBusy = false;
    }
}

/** One part of the report: its text, and whether it goes into the file. */
class PartView {
    readonly element = element("section", "report-part");
    private readonly choice: Checkbox;
    private readonly text = element("pre", "");

    constructor(readonly part: ReportPart) {
        this.choice = checkbox(part.title, () => this.showChoice());
        // It scrolls, which also has to work with the keyboard.
        this.text.tabIndex = 0;
        this.text.setAttribute("role", "region");
        this.text.setAttribute("aria-label", part.title);
        this.element.append(this.choice.label, this.text);
    }

    get isIncluded(): boolean {
        return this.choice.input.checked;
    }

    showText(hidesNames: boolean): void {
        this.text.textContent = hidesNames ? this.part.textWithoutNames : this.part.text;
    }

    /** The newest messages of the log are at its end. */
    scrollToEnd(): void {
        this.text.scrollTop = this.text.scrollHeight;
    }

    private showChoice(): void {
        this.element.classList.toggle("left-out", !this.isIncluded);
    }
}

interface Checkbox {
    label: HTMLLabelElement;
    input: HTMLInputElement;
}

/** A ticked checkbox with its label around it. */
function checkbox(text: string, onChange: () => void): Checkbox {
    const input = element("input", "");
    input.type = "checkbox";
    input.checked = true;
    input.addEventListener("change", onChange);
    const label = element("label", "report-choice");
    label.append(input, text);
    return { label, input };
}
