import type { LogStep } from "../../api";
import { actionButton } from "../../shared/controls";
import { element } from "../../shared/dom";
import { STATE_GROUPS, STATE_LABELS, stepName, stepTime } from "./job-log-texts";

/** A step in the list, which shows its log. It is kept, so that the focus stays on it. */
export class StepView {
    readonly element = element("li", "");
    private readonly name = element("span", "job-log-step-name");
    private readonly state = element("span", "history-result");
    private readonly time = element("span", "history-time");
    private readonly button: HTMLButtonElement;

    constructor(onChoose: () => void) {
        this.button = actionButton("", onChoose);
        this.button.className = "job-log-step";
        this.button.append(this.name, " ", this.state, " ", this.time);
        this.element.append(this.button);
    }

    show(step: LogStep, isChosen: boolean, now: number): void {
        this.name.textContent = stepName(step);
        this.state.textContent = STATE_LABELS[step.state];
        this.state.dataset.result = STATE_GROUPS[step.state];
        this.time.textContent = stepTime(step, now);
        if (isChosen) this.button.setAttribute("aria-current", "true");
        else this.button.removeAttribute("aria-current");
    }
}
