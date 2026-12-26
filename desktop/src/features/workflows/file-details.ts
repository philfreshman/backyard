import type { JobCheck, WorkflowFileCheck, WorkflowProblem } from "../../api";
import { element } from "../../shared/dom";
import { jobText, problemText, SKIP_TEXTS, stateLabel } from "./workflow-texts";

/** What was found in one workflow file, with `setup` below it. */
export function fileDetails(
    { name, outcome }: WorkflowFileCheck,
    setup: HTMLElement | null,
): HTMLElement {
    const details = element("details", "check-file");
    const state = "checked" in outcome ? outcome.checked.state : null;
    const label = element("span", "check-state", stateLabel(state));
    label.dataset.fileState = state ?? "";
    const summary = element("summary", "");
    summary.append(element("code", "", name), " ", label);
    details.append(summary);
    if ("skipped" in outcome) {
        details.append(element("p", "hint", SKIP_TEXTS[outcome.skipped]));
        return details;
    }
    const { problems, jobs } = outcome.checked;
    details.open = state === "needs_fix";
    if (problems.length > 0) details.append(problemList(problems, jobs));
    if (jobs.length > 0) details.append(jobList(jobs));
    if (setup) details.append(setup);
    return details;
}

function problemList(problems: WorkflowProblem[], jobs: JobCheck[]): HTMLElement {
    return list(
        "Problems",
        problems.map((problem) => {
            const item = element("li", "check-problem", problemText(problem, jobs));
            item.dataset.problem = problem.code;
            return item;
        }),
    );
}

function jobList(jobs: JobCheck[]): HTMLElement {
    return list(
        "Jobs",
        jobs.map((job) => {
            const item = element("li", "");
            item.dataset.job = job.id;
            item.append(element("code", "", job.id), ` ${jobText(job)}`);
            return item;
        }),
    );
}

function list(label: string, items: HTMLElement[]): HTMLElement {
    const node = element("ul", "check-list");
    // WebKit drops the list role of unstyled lists.
    node.setAttribute("role", "list");
    node.setAttribute("aria-label", label);
    node.append(...items);
    return node;
}
