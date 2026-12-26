import type { ConnectionStatus } from "../api";
import { fromMarkup, required } from "../shared/dom";
import type { PageName } from "./navigation";
import { statusLabel } from "./status";

/** What stays while the pages change: the sidebar, and an empty place for each page. */
export class Frame {
    private readonly status: HTMLElement;

    constructor(
        private readonly root: HTMLElement,
        deviceId: string,
    ) {
        root.replaceChildren(
            fromMarkup(`
    <aside class="sidebar">
      <div class="brand">Backyard</div>
      <nav>
        <a class="nav active" href="#dashboard" data-nav="dashboard">Dashboard</a>
        <a class="nav" href="#runs" data-nav="runs">Runs</a>
        <a class="nav" href="#guide" data-nav="guide">Setup guide</a>
        <a class="nav" href="#settings" data-nav="settings">Settings</a>
      </nav>
      <div class="presence">
        <span class="status" data-status></span>
        <span class="hint">Device <code data-device-id></code></span>
      </div>
    </aside>
    <main class="content" data-page="dashboard"></main>
    <main class="content" data-page="runs" hidden></main>
    <main class="content" data-page="guide" hidden></main>
    <main class="content" data-page="settings" hidden></main>`),
        );
        required(root, "[data-device-id]").textContent = deviceId;
        this.status = required(root, "[data-status]");
    }

    page(name: PageName): HTMLElement {
        return required(this.root, `[data-page="${name}"]`);
    }

    showStatus(status: ConnectionStatus): void {
        this.status.textContent = statusLabel(status);
        this.status.dataset.status = status;
    }

    /** Without its link, nobody gets to the page of the guide. */
    removeGuideLink(): void {
        required(this.root, '[data-nav="guide"]').remove();
    }
}
