import type { DesktopApi, LinkedInstallation } from "./api";
import { statusLabel } from "./status";

/** Renders the dashboard into `root` and keeps it up to date. */
export async function mountDashboard(root: HTMLElement, api: DesktopApi): Promise<void> {
  const initial = await api.dashboard();
  root.replaceChildren(layout(initial.deviceId));

  const status = required(root, "[data-status]");
  const links = required(root, "[data-links]");
  const error = required(root, "[data-error]");

  const showError = (message: unknown) => {
    error.textContent = String(message);
    error.hidden = false;
  };
  const showLinks = (installations: LinkedInstallation[]) => {
    error.hidden = true;
    links.replaceChildren(...linkList(installations, unlink));
  };
  const unlink = (installationId: number) => {
    api.unlink(installationId).then(showLinks, showError);
  };

  const showStatus = (value: typeof initial.status) => {
    status.textContent = statusLabel(value);
    status.dataset.status = value;
  };

  showStatus(initial.status);
  links.replaceChildren(...linkList(initial.links, unlink));
  required(root, "[data-link-repository]").addEventListener("click", () => {
    api.startLink().catch(showError);
  });

  await Promise.all([api.onStatus(showStatus), api.onLinks(showLinks), api.onLinkError(showError)]);
  // The worker knows best: drop links that were uninstalled or moved, and fill in repositories.
  api.refreshLinks().then(showLinks, () => {});
}

function layout(deviceId: string): DocumentFragment {
  const template = document.createElement("template");
  template.innerHTML = `
    <aside class="sidebar">
      <div class="brand">backyard-ci</div>
      <nav><a class="nav active" href="#">Dashboard</a></nav>
      <div class="presence">
        <span class="status" data-status></span>
        <span class="hint">Device <code data-device-id></code></span>
      </div>
    </aside>
    <main class="content">
      <header>
        <div>
          <h1>Dashboard</h1>
          <p class="hint">Runs you trigger execute here. Everything else falls back to GitHub.</p>
        </div>
        <button class="primary" type="button" data-link-repository>Link repository</button>
      </header>
      <p class="error" role="alert" data-error hidden></p>
      <section>
        <h2>Linked repositories</h2>
        <div class="links" data-links></div>
      </section>
    </main>`;
  const fragment = template.content;
  required(fragment, "[data-device-id]").textContent = deviceId;
  return fragment;
}

function linkList(
  installations: LinkedInstallation[],
  unlink: (installationId: number) => void,
): HTMLElement[] {
  if (installations.length === 0) {
    const empty = element(
      "p",
      "empty",
      "No repositories linked yet. Link one to run its jobs here.",
    );
    empty.dataset.empty = "";
    return [empty];
  }
  return installations.map((installation) => {
    const card = element("article", "link");
    card.dataset.installation = String(installation.installationId);

    const repositories = element("ul", "repositories");
    for (const name of installation.repositories) {
      const item = element("li", "", name);
      item.dataset.repository = "";
      repositories.append(item);
    }
    if (installation.repositories.length === 0) {
      repositories.append(element("li", "hint", "Repositories not loaded yet"));
    }

    const button = element("button", "secondary", "Unlink");
    button.type = "button";
    button.addEventListener("click", () => unlink(installation.installationId));

    const title = element("div", "hint", `Installation ${installation.installationId}`);
    card.append(title, repositories, button);
    return card;
  });
}

function element<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  className: string,
  text?: string,
): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

function required(root: ParentNode, selector: string): HTMLElement {
  const node = root.querySelector<HTMLElement>(selector);
  if (!node) throw new Error(`dashboard is missing ${selector}`);
  return node;
}
