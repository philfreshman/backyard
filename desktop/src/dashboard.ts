import type { DesktopApi, EngineApi, LinkedInstallation } from "./api";
import { element, required } from "./dom";
import { mountEngineSettings } from "./settings";
import { statusLabel } from "./status";

/** Renders the app (dashboard and settings) into `root` and keeps it up to date. */
export async function mountDashboard(
  root: HTMLElement,
  api: DesktopApi & EngineApi,
): Promise<void> {
  const initial = await api.dashboard();
  root.replaceChildren(layout(initial.deviceId));
  setUpNavigation(root, api);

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
      <nav>
        <a class="nav active" href="#dashboard" data-nav="dashboard">Dashboard</a>
        <a class="nav" href="#settings" data-nav="settings">Settings</a>
      </nav>
      <div class="presence">
        <span class="status" data-status></span>
        <span class="hint">Device <code data-device-id></code></span>
      </div>
    </aside>
    <main class="content" data-page="dashboard">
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
    </main>
    <main class="content" data-page="settings" hidden>
      <header><h1>Settings</h1></header>
      <div data-settings></div>
    </main>`;
  const fragment = template.content;
  required(fragment, "[data-device-id]").textContent = deviceId;
  return fragment;
}

/** Switches pages from the sidebar; settings load (and check the engine) when first opened. */
function setUpNavigation(root: HTMLElement, api: EngineApi): void {
  let settingsLoaded = false;
  for (const link of root.querySelectorAll<HTMLElement>("[data-nav]")) {
    link.addEventListener("click", (event) => {
      event.preventDefault();
      const page = link.dataset.nav;
      for (const other of root.querySelectorAll<HTMLElement>("[data-nav]")) {
        other.classList.toggle("active", other === link);
      }
      for (const section of root.querySelectorAll<HTMLElement>("[data-page]")) {
        section.hidden = section.dataset.page !== page;
      }
      if (page === "settings" && !settingsLoaded) {
        settingsLoaded = true;
        const container = required(root, "[data-settings]");
        mountEngineSettings(container, api).catch((error: unknown) => {
          container.textContent = `Could not load settings: ${String(error)}`;
        });
      }
    });
  }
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
