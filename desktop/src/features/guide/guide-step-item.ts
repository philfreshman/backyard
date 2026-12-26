import { paragraph } from "../../shared/controls";
import { element } from "../../shared/dom";
import { type Step, STEP_TITLES } from "./guide-steps";

/** What a step shows. It is only built again when `key` changes, so that ticks and focus stay. */
export interface StepBody {
    key: unknown;
    build(): HTMLElement[];
    /** A problem that may pass by itself. It is shown above, without building the rest again. */
    problem?: string | null;
}

export interface StepLook {
    state: "done" | "current" | "waiting";
    /** What was found, for a step that is done, or what the user should know about the open one. */
    summary: string;
    body: StepBody | null;
}

const STATE_TEXTS: Record<StepLook["state"], string> = {
    done: "Done",
    current: "Now",
    waiting: "Later",
};

/** One step in the list: a number or tick, the title, and what to do while it is the current one. */
export class StepItem {
    readonly node = element("li", "guide-step");
    readonly title = element("h2", "");
    private readonly mark = element("span", "guide-mark");
    private readonly state = element("span", "guide-state");
    private readonly summary = paragraph("", "hint");
    private readonly problem = paragraph("", "error");
    private readonly body = element("div", "guide-body");
    private bodyKey = "";

    constructor(
        readonly step: Step,
        private readonly number: number,
    ) {
        this.node.dataset.step = step;
        this.mark.setAttribute("aria-hidden", "true");
        this.title.textContent = STEP_TITLES[step];
        // Only for the focus to land on when a step is ticked off under the user's hands.
        this.title.tabIndex = -1;
        this.body.hidden = true;
        const head = element("div", "guide-head");
        head.append(this.mark, this.title, this.state);
        this.node.append(head, this.summary, this.problem, this.body);
    }

    /** Returns whether the control with the keyboard focus went away. */
    update({ state, summary, body }: StepLook): boolean {
        this.node.dataset.state = state;
        if (state === "current") this.node.setAttribute("aria-current", "step");
        else this.node.removeAttribute("aria-current");
        this.mark.textContent = state === "done" ? "✓" : String(this.number);
        this.state.textContent = STATE_TEXTS[state];
        this.summary.textContent = summary;
        this.summary.hidden = summary === "";
        this.problem.textContent = body?.problem ?? "";
        this.problem.hidden = !body?.problem;
        return this.updateBody(body);
    }

    private updateBody(body: StepBody | null): boolean {
        const key = body ? JSON.stringify(body.key) : "";
        if (key === this.bodyKey) return false;
        this.bodyKey = key;
        const focused = document.activeElement;
        const hadFocus = this.body.contains(focused);
        this.body.replaceChildren(...(body?.build() ?? []));
        this.body.hidden = body === null;
        if (!hadFocus) return false;
        const sameButton = [...this.body.querySelectorAll("button")].find(
            ({ textContent }) => textContent === focused?.textContent,
        );
        sameButton?.focus();
        return sameButton === undefined;
    }
}
