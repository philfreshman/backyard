import type {
    DesktopApi,
    JobCheck,
    LinkedInstallation,
    RepositoryCheck,
    SetupState,
    WorkflowFileCheck,
    WorkflowProblem,
} from "../../api";
import { element } from "../../shared/dom";
import { type StarterApi, starterView } from "./starter-workflow";
import { type SetupApi, setupView } from "./workflow-setup";
import {
    jobText,
    NOT_CHECKED,
    problemText,
    SKIP_TEXTS,
    stateLabel,
    summaryText,
} from "./workflow-texts";

// Every check costs GitHub requests, which all repositories of an installation share.
const MAX_CHECKS_AT_ONCE = 3;
const MAX_AUTOMATIC_CHECKS = 25;

type WorkflowApi = SetupApi & StarterApi & Pick<DesktopApi, "checkWorkflows">;

/** A workflow whose pick job lacks the permission to ask Backyard. */
export interface CannotAsk {
    repository: string;
    file: string;
    job: string;
}

/** Checks the workflows of linked repositories and keeps one panel with the result for each. */
export class WorkflowChecks {
    private readonly panels = new Map<string, HTMLElement>();
    /** By panel, what the last check of its repository found. */
    private readonly results = new Map<string, CannotAsk[]>();
    private readonly waiting: (() => Promise<void>)[] = [];
    private running = 0;
    private automaticChecks = 0;

    constructor(
        private readonly api: WorkflowApi,
        /** What `cannotAsk` returns may have changed. */
        private readonly onChange: () => void = () => {},
    ) {}

    /** The workflows whose pick job lacks the permission to ask, as of their last check. */
    cannotAsk(): CannotAsk[] {
        return [...this.results.values()].flat();
    }

    /** The panel of a repository. The same one each time, so drawing the list again checks nothing. */
    panel(installationId: number, repository: string): HTMLElement {
        const key = panelKey(installationId, repository);
        const known = this.panels.get(key);
        if (known) return known;
        const panel = element("div", "workflow-check");
        this.panels.set(key, panel);
        this.fillPanel(panel, installationId, repository, () => this.panels.get(key) === panel);
        return panel;
    }

    /** Forgets the repositories that are no longer linked. */
    keepOnly(installations: LinkedInstallation[]): void {
        const linked = new Set(
            installations.flatMap(({ installationId, repositories }) =>
                repositories.map((repository) => panelKey(installationId, repository)),
            ),
        );
        for (const key of this.panels.keys()) {
            if (linked.has(key)) continue;
            this.panels.delete(key);
            this.results.delete(key);
        }
        this.onChange();
    }

    private fillPanel(
        panel: HTMLElement,
        installationId: number,
        repository: string,
        isLinked: () => boolean,
    ): void {
        const owner = { installationId, repository };
        const findings = ({ workflows, starter }: RepositoryCheck) =>
            starter
                ? [starterView(starter, repository, this.api)]
                : workflows.map((file) => fileDetails(file, setupView(file, owner, this.api)));
        const view = new PanelView(panel, repository, findings, () => start());
        const start = () => {
            view.showChecking();
            this.enqueue(async () => {
                // It may have been unlinked while it waited for its turn.
                if (!isLinked()) return;
                await this.api.checkWorkflows(installationId, repository).then(
                    (result) => {
                        view.showResult(result);
                        if (isLinked())
                            this.remember(owner, workflowsWithoutPermission(repository, result));
                    },
                    (error: unknown) => {
                        view.showFailure(error);
                        this.remember(owner, []);
                    },
                );
            });
        };
        if (this.automaticChecks < MAX_AUTOMATIC_CHECKS) {
            this.automaticChecks += 1;
            start();
        }
    }

    private remember(
        { installationId, repository }: { installationId: number; repository: string },
        workflows: CannotAsk[],
    ): void {
        this.results.set(panelKey(installationId, repository), workflows);
        this.onChange();
    }

    private enqueue(run: () => Promise<void>): void {
        this.waiting.push(run);
        this.runNext();
    }

    private runNext(): void {
        if (this.running >= MAX_CHECKS_AT_ONCE) return;
        const run = this.waiting.shift();
        if (!run) return;
        this.running += 1;
        void run().finally(() => {
            this.running -= 1;
            this.runNext();
        });
    }
}

const panelKey = (installationId: number, repository: string) => `${installationId}:${repository}`;

const workflowsWithoutPermission = (
    repository: string,
    { workflows }: RepositoryCheck,
): CannotAsk[] =>
    workflows.flatMap(({ name, outcome }) =>
        ("checked" in outcome ? outcome.checked.problems : [])
            .filter(({ code }) => code === "no_id_token")
            .map(({ job }) => ({ repository, file: name, job: job ?? "pick" })),
    );

class PanelView {
    private readonly state = element("span", "check-state", NOT_CHECKED);
    private readonly summary = element("span", "check-summary");
    private readonly button = element("button", "secondary", "Check");
    private readonly findings = element("div", "check-files");
    private isChecking = false;

    constructor(
        private readonly panel: HTMLElement,
        private readonly repository: string,
        /** What to show below the state of the repository. */
        private readonly findingsOf: (result: RepositoryCheck) => HTMLElement[],
        onCheck: () => void,
    ) {
        this.state.dataset.checkState = "";
        this.summary.dataset.checkSummary = "";
        this.button.type = "button";
        this.nameButton("Check");
        this.button.addEventListener("click", () => {
            // Not `disabled`, which would take the keyboard focus away.
            if (this.isChecking) return;
            // Only announce what was asked for, not every check at the start.
            line.setAttribute("role", "status");
            onCheck();
        });
        const line = element("div", "check-result");
        line.append(this.state, this.summary);
        const head = element("div", "check-head");
        head.append(line, this.button);
        panel.append(head, this.findings);
    }

    showChecking(): void {
        this.setChecking(true);
        this.show("Checking", "Reading the workflow files…");
    }

    showResult(result: RepositoryCheck): void {
        this.setChecking(false);
        this.show(stateLabel(result.state), summaryText(result), result.state);
        this.findings.replaceChildren(...this.findingsOf(result));
    }

    showFailure(error: unknown): void {
        this.setChecking(false);
        this.show(NOT_CHECKED, `Could not check the workflows: ${String(error)}`);
        // An old result next to a failure would look current.
        this.findings.replaceChildren();
    }

    private show(label: string, summary: string, state: SetupState | null = null): void {
        this.state.textContent = label;
        this.state.dataset.checkState = state ?? "";
        this.summary.textContent = summary;
    }

    private setChecking(isChecking: boolean): void {
        this.isChecking = isChecking;
        this.panel.ariaBusy = String(isChecking);
        this.button.setAttribute("aria-disabled", String(isChecking));
        this.nameButton("Check again");
    }

    private nameButton(label: string): void {
        this.button.textContent = label;
        this.button.setAttribute("aria-label", `${label}: ${this.repository}`);
    }
}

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
