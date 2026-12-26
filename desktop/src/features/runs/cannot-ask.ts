import { actionButton, paragraph, plainList } from "../../shared/controls";
import { element } from "../../shared/dom";

/** A workflow whose pick job lacks the permission to ask Backyard. */
export interface CannotAsk {
    repository: string;
    file: string;
    job: string;
}

const MISSING_LINES = "permissions:\n  id-token: write";

/**
 * Explains the runs that Backyard never hears of. It names workflows and no runs, because the app
 * only knows the files and not whether one of them ran.
 */
export class CannotAskNotice {
    readonly element = element("section", "card");
    private readonly workflows = plainList("history-cannot-ask", []);

    constructor(onShowWorkflows: () => void) {
        this.element.dataset.cannotAsk = "";
        this.element.hidden = true;
        this.element.setAttribute("aria-label", "Workflows that can't ask Backyard");
        const lines = element("pre", "history-lines");
        lines.append(element("code", "", MISSING_LINES));
        this.element.append(
            paragraph(
                "On the default branch, these workflows can't ask Backyard where to run. A run of such a file goes to GitHub and can't show up here:",
            ),
            this.workflows,
            paragraph(
                'GitHub only lets a job ask if it has the permission "id-token: write". Add these lines to the pick job. If it already has "permissions:", add only the second line below it:',
            ),
            lines,
            actionButton("Show the workflows", onShowWorkflows),
        );
    }

    show(workflows: CannotAsk[]): void {
        this.element.hidden = workflows.length === 0;
        this.workflows.replaceChildren(
            ...workflows.map(({ repository, file, job }) => {
                const item = element("li", "");
                item.append(element("code", "", file), ` in ${repository}, job "${job}"`);
                return item;
            }),
        );
    }
}
