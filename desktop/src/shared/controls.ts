import { element } from "./dom";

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

/** Moves the focus after an answer that took a while, unless the user left `home` for something else. */
export function focusFrom(home: HTMLElement, control: HTMLElement): void {
    const { activeElement, body } = document;
    if (activeElement === body || home.contains(activeElement)) control.focus();
}

/** `id` has to be the only one on the page. */
export function checkboxWithHint(id: string, label: string, hint: string) {
    const input = element("input", "");
    input.type = "checkbox";
    input.id = id;
    const name = element("label", "", label);
    name.htmlFor = id;
    const explanation = paragraph(hint, "hint");
    explanation.id = `${id}-hint`;
    input.setAttribute("aria-describedby", explanation.id);
    const node = element("div", "checkbox-with-hint");
    node.append(input, name, explanation);
    return { node, input };
}

/** A list without bullets. WebKit drops the list role of those, so it is named again. */
export function plainList(className: string, items: HTMLElement[]): HTMLElement {
    const list = element("ul", className);
    list.setAttribute("role", "list");
    list.append(...items);
    return list;
}
