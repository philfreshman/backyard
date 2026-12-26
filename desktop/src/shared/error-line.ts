import { element } from "./dom";

/** Says what went wrong, until the next try. Screen readers read it out at once. */
export class ErrorLine {
    readonly element = element("p", "error");

    constructor() {
        this.element.setAttribute("role", "alert");
        this.clear();
    }

    show(failure: unknown): void {
        this.element.textContent = String(failure);
        this.element.hidden = false;
    }

    clear(): void {
        this.element.hidden = true;
    }
}
