import type { Step } from "../features/guide/guide-steps";
import { element } from "./dom";

export const STEP_TITLES: Record<Step, string> = {
    engine: "Container engine",
    github: "GitHub",
    repository: "Repository",
    workflow: "Workflow file",
    firstRun: "First run",
};

export const paragraph = (text: string, className = "") => element("p", className, text);

export function actionButton(
    label: string,
    onClick: () => void,
    className: "primary" | "secondary" = "secondary",
): HTMLButtonElement {
    const button = element("button", className, label);
    button.type = "button";
    button.addEventListener("click", onClick);
    return button;
}

/** A list without bullets. WebKit drops the list role of those, so it is named again. */
export function plainList(className: string, items: HTMLElement[]): HTMLElement {
    const list = element("ul", className);
    list.setAttribute("role", "list");
    list.append(...items);
    return list;
}
