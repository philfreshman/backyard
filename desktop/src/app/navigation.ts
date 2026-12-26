import type { Page } from "../shared/page";

export type PageName = "dashboard" | "runs" | "guide" | "settings";

/** Switches pages, from the sidebar or from a button on another page. */
export class Navigation {
    private readonly pages = new Map<PageName, Page>();

    constructor(private readonly root: HTMLElement) {
        for (const link of this.links()) {
            link.addEventListener("click", (event) => {
                event.preventDefault();
                this.open(link.dataset.nav as PageName);
            });
        }
    }

    /** Tells `page` from now on when it is opened and when another one covers it. */
    add(name: PageName, page: Page): void {
        this.pages.set(name, page);
    }

    open(name: PageName): void {
        for (const link of this.links()) {
            const isOpen = link.dataset.nav === name;
            link.classList.toggle("active", isOpen);
            if (isOpen) link.setAttribute("aria-current", "page");
            else link.removeAttribute("aria-current");
        }
        for (const section of this.root.querySelectorAll<HTMLElement>("[data-page]")) {
            section.hidden = section.dataset.page !== name;
        }
        for (const [other, page] of this.pages) if (other !== name) page.setShown(false);
        this.pages.get(name)?.setShown(true);
    }

    /** For a button that disappears with its page, and would take the keyboard focus with it. */
    openWithFocus(name: PageName): void {
        this.open(name);
        this.root.querySelector<HTMLElement>(`[data-page="${name}"] h1`)?.focus();
    }

    private links(): NodeListOf<HTMLElement> {
        return this.root.querySelectorAll<HTMLElement>("[data-nav]");
    }
}
