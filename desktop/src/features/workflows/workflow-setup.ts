import type {
    ClaudeApi,
    Handover,
    JobCheck,
    JobChoice,
    Proposal,
    Refusal,
    SetupAnswer,
    WorkflowApi,
    WorkflowChoice,
    WorkflowFileCheck,
} from "../../api";
import { element } from "../../shared/dom";
import { beforeAfterView } from "./before-after";
import { type ClaudeHost, ClaudePanel } from "./claude-panel";
import { type PullRequestHost, PullRequestPanel, type PullRequestPanelApi } from "./pull-request";
import { OUTDATED as NOT_OPENED } from "./pull-request-texts";
import { count, noteText, problemText, refusalText } from "./workflow-texts";

export type SetupApi = Pick<WorkflowApi, "proposeWorkflow" | "editWorkflowOnGithub"> &
    PullRequestPanelApi &
    ClaudeApi;

/** Where a workflow file is. */
export interface FileOwner {
    installationId: number;
    repository: string;
}

const ALREADY_SET_UP = "already runs where the pick job says";
const PASTE_STEPS =
    "Select everything in the editor, paste, look at the change under Preview, and commit it.";

/** What follows after the user took the new file to GitHub. */
export interface AfterHandover {
    /** What to do once the change is committed. */
    nextStep: string;
    onHandedOver?: () => void;
    /** Backyard opened a pull request with the change, or found it open. */
    onPullRequest?: (number: number) => void;
}

export const CHECK_AGAIN: AfterHandover = {
    nextStep: "Once it is on the default branch, choose Check again.",
};

/** Lets the user tick jobs and take over the changed file. Null if there is nothing to offer. */
export function setupView(
    { name, outcome, setup }: WorkflowFileCheck,
    owner: FileOwner,
    api: SetupApi,
    after = CHECK_AGAIN,
): HTMLElement | null {
    if (!setup || !("checked" in outcome)) return null;
    const checks = outcome.checked.jobs;
    if (setup.refusal) {
        // The check already lists what is wrong with a broken file.
        if (setup.refusal.code === "not_a_workflow") return null;
        const reason = refusalText(setup.refusal, checks);
        return element("p", "setup-refusal", `Backyard can't change this file for you. ${reason}`);
    }
    if (setup.jobs.every(({ choice }) => choice === "already_set_up")) return null;
    const boxes = setup.jobs.map(({ id, choice }) => jobBox(id, choice, checks));
    return new SetupForm(boxes, checks, { ...owner, file: name }, api, after).form;
}

let lastId = 0;

/** A checkbox for a job, or a disabled one with the reason next to it. */
function jobBox(id: string, choice: JobChoice, checks: JobCheck[]): HTMLElement {
    const box = element("input", "");
    box.type = "checkbox";
    box.value = id;
    box.disabled = !canBeTicked(choice);
    box.checked = choice === "already_set_up";
    const label = element("label", "");
    label.append(box, element("code", "", id));
    const row = element("div", "setup-job");
    row.append(label);
    if (choice !== "available") {
        const reason = element("span", "setup-reason", reasonText(choice, checks));
        lastId += 1;
        reason.id = `setup-reason-${lastId}`;
        box.setAttribute("aria-describedby", reason.id);
        row.append(reason);
    }
    return row;
}

/** Whether there may be a change that lets the job run here. */
export const canBeTicked = (choice: JobChoice) =>
    choice === "available" || (choice !== "already_set_up" && "needs_claude" in choice);

function reasonText(choice: Exclude<JobChoice, "available">, checks: JobCheck[]): string {
    if (choice === "already_set_up") return ALREADY_SET_UP;
    if ("refused" in choice) return refusalText(choice.refused, checks);
    return `${refusalText(choice.needs_claude, checks)} You can ask Claude.`;
}

class SetupForm {
    readonly form = element("form", "setup");
    private readonly status = element("p", "setup-status");
    private readonly result = element("div", "setup-result");
    private readonly proposeButton = element("button", "secondary", "Show the change");
    private pullRequest: PullRequestPanel | null = null;
    private claude: ClaudePanel | null = null;
    /** Counts the choices, so that an answer to an earlier one can be told apart. */
    private choiceNumber = 0;
    /** The choice that a request is running for. */
    private busyWith: number | null = null;

    constructor(
        private readonly boxes: HTMLElement[],
        private readonly checks: JobCheck[],
        private readonly file: Omit<WorkflowChoice, "jobs">,
        private readonly api: SetupApi,
        private readonly after: AfterHandover,
    ) {
        const fieldset = element("fieldset", "setup-jobs");
        fieldset.append(element("legend", "", "Jobs to run on this machine"), ...boxes);
        fieldset.addEventListener("change", () => this.forgetProposal());
        this.status.setAttribute("role", "status");
        this.form.append(fieldset);
        if (this.jobBoxes().some((box) => !box.disabled)) {
            this.proposeButton.setAttribute("aria-label", `Show the change: ${file.file}`);
            this.form.append(this.proposeButton);
        }
        this.form.append(this.status, this.result);
        this.form.addEventListener("submit", (event) => {
            event.preventDefault();
            void this.propose();
        });
    }

    private jobBoxes(): HTMLInputElement[] {
        return this.boxes.flatMap((row) => [...row.querySelectorAll("input")]);
    }

    /** The ticked jobs that aren't set up yet. */
    private ticked(): string[] {
        const isTicked = (box: HTMLInputElement) => box.checked && !box.disabled;
        return this.jobBoxes()
            .filter(isTicked)
            .map((box) => box.value);
    }

    private forgetProposal(): void {
        this.choiceNumber += 1;
        this.status.textContent = "";
        this.closePanels();
        this.result.replaceChildren();
    }

    private closePanels(): void {
        this.pullRequest?.close();
        this.pullRequest = null;
        this.claude?.close();
        this.claude = null;
    }

    private async propose(): Promise<void> {
        const jobs = this.ticked();
        if (jobs.length === 0) {
            this.status.textContent = "Tick at least one job.";
            return;
        }
        const choice = { ...this.file, jobs };
        await this.ask("Reading the file on GitHub…", async (isCurrent) => {
            try {
                const answer = await this.api.proposeWorkflow(choice);
                if (isCurrent()) this.show(answer, choice);
            } catch (error) {
                if (!isCurrent()) return;
                this.result.replaceChildren();
                this.status.textContent = `Could not work out the change: ${String(error)}`;
            }
        });
    }

    private async handOver(
        choice: WorkflowChoice,
        request: () => Promise<Handover>,
    ): Promise<void> {
        this.pullRequest?.close();
        await this.ask("Checking the file on GitHub…", async (isCurrent) => {
            try {
                const handover = await request();
                if ("outdated" in handover) {
                    if (isCurrent()) this.show(handover.outdated, choice, OUTDATED);
                } else {
                    this.status.textContent = isCurrent()
                        ? `${handoverText(handover)} ${this.after.nextStep}`
                        : EARLIER_COPY;
                    this.after.onHandedOver?.();
                }
            } catch (error) {
                if (isCurrent())
                    this.status.textContent = `GitHub was not opened: ${String(error)}`;
            }
        });
    }

    /** Runs one request at a time for the same ticks. `isCurrent` says whether the ticks are still the same. */
    private async ask(
        waiting: string,
        request: (isCurrent: () => boolean) => Promise<void>,
    ): Promise<void> {
        const asked = this.choiceNumber;
        if (this.busyWith === asked) return;
        this.busyWith = asked;
        this.status.textContent = waiting;
        await request(() => this.choiceNumber === asked);
        if (this.busyWith === asked) this.busyWith = null;
    }

    private show(answer: SetupAnswer, choice: WorkflowChoice, before = ""): void {
        const hadFocus = this.result.contains(document.activeElement);
        this.showOutcome(answer, choice, before);
        // The button that had the focus is gone, and the keyboard would start at the top again.
        if (hadFocus) (this.result.querySelector("button") ?? this.proposeButton).focus();
    }

    private showOutcome(
        { version, outcome, claudeCanTry }: SetupAnswer,
        choice: WorkflowChoice,
        before: string,
    ): void {
        this.closePanels();
        if ("refused" in outcome) {
            this.status.textContent = before + this.refusalOf(outcome.refused);
            if (claudeCanTry)
                this.claude = new ClaudePanel(choice, this.api, this.claudeHost(choice));
            const panel = this.claude ? [this.claude.node] : [];
            this.result.replaceChildren(...this.problemsOf(outcome.refused), ...panel);
            return;
        }
        const { proposal } = outcome;
        this.status.textContent = before + summaryOf(proposal);
        const button = element("button", "primary", "Copy the new file and open GitHub");
        button.type = "button";
        button.addEventListener("click", () => {
            void this.handOver(choice, () => this.api.editWorkflowOnGithub(choice, version));
        });
        const host = this.pullRequestHost(choice);
        this.pullRequest = new PullRequestPanel(choice, version, this.api, host);
        this.result.replaceChildren(
            ...notesOf(proposal),
            // Above the lines, so that what `status` says after a click is in sight.
            button,
            this.pullRequest.node,
            beforeAfterView(choice.file, proposal.rows),
        );
    }

    private pullRequestHost(choice: WorkflowChoice): PullRequestHost {
        return {
            say: (text) => {
                this.status.textContent = text;
            },
            ask: (waiting, request) => this.ask(waiting, request),
            showOutdated: (answer) => this.show(answer, choice, NOT_OPENED),
            nextStep: this.after.nextStep,
            onPullRequest: (number) => this.after.onPullRequest?.(number),
        };
    }

    private claudeHost(choice: WorkflowChoice): ClaudeHost {
        return {
            say: (text) => {
                this.status.textContent = text;
            },
            ask: (waiting, request) => this.ask(waiting, request),
            handOver: (request) => void this.handOver(choice, request),
            showOutdated: (answer, before) => this.show(answer, choice, before),
        };
    }

    private refusalOf(refusal: Refusal): string {
        const about = refusal.job === null ? "" : `Job "${refusal.job}": `;
        return `Backyard can't make this change for you. ${about}${refusalText(refusal, this.checks)}`;
    }

    private problemsOf({ problems }: Refusal): HTMLElement[] {
        if (problems.length === 0) return [];
        return [
            listOf(problems.map((problem) => element("li", "", problemText(problem, this.checks)))),
        ];
    }
}

/** The clipboard no longer fits what the window shows, so this doesn't tell the user to paste it. */
const EARLIER_COPY =
    "The file for the jobs you ticked before is in your clipboard. To use your new choice, show the change and copy it again.";
const OUTDATED =
    "The file changed on GitHub since you saw the change. Nothing was copied. This is the change for the file as it is now. ";

function summaryOf({ rows }: Proposal): string {
    const linesWith = (change: string) => rows.filter((row) => row.change === change).length;
    const added = linesWith("added");
    const changed = linesWith("changed");
    const parts = [
        ...(added > 0 ? [`adds ${count(added, "line")}`] : []),
        ...(changed > 0 ? [`changes ${count(changed, "line")}`] : []),
    ];
    return `This ${parts.join(" and ")}. Everything else stays as it is.`;
}

function handoverText(handover: Exclude<Handover, { outdated: SetupAnswer }>): string {
    if ("only_copied" in handover) {
        const { url, error } = handover.only_copied;
        return `The new file is in your clipboard, but the browser didn't open (${error}). Open ${url} yourself. ${PASTE_STEPS}`;
    }
    const copied = "The new file is in your clipboard, and GitHub opens in your browser.";
    const pencil = handover.opened.isEditor ? "" : " Choose the pencil there to edit the file.";
    return `${copied}${pencil} ${PASTE_STEPS}`;
}

function notesOf({ notes }: Proposal): HTMLElement[] {
    if (notes.length === 0) return [];
    const items = notes.map((note) => {
        const item = element("li", "", noteText(note));
        item.dataset.note = note.code;
        return item;
    });
    return [listOf(items)];
}

function listOf(items: HTMLElement[]): HTMLElement {
    const list = element("ul", "setup-notes");
    list.append(...items);
    return list;
}
