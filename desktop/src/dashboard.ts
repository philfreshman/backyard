import type { DesktopApi, EngineApi, LinkedInstallation } from "./api";
import { element, required } from "./dom";
import { mountEngineSettings } from "./settings";
import { statusLabel } from "./status";
import { WorkflowChecks } from "./workflows";

/** Renders the app (dashboard and settings) into `root` and keeps it up to date. */
export async function mountDashboard(
  root: HTMLElement,
  api: DesktopApi & EngineApi,
): Promise<void> {
  const initial = await api.dashboard();
  root.replaceChildren(layout(initial.deviceId), suggestions(initial.suggestedImages));
  setUpNavigation(root, api);

  const status = required(root, "[data-status]");
  const links = required(root, "[data-links]");
  const error = required(root, "[data-error]");

  const showError = (message: unknown) => {
    error.textContent = String(message);
    error.hidden = false;
  };
  const workflows = new WorkflowChecks(api.checkWorkflows.bind(api));
  const drawLinks = (installations: LinkedInstallation[]) => {
    workflows.keepOnly(installations);
    links.replaceChildren(...linkList(installations, unlink, images, workflows));
  };
  const showLinks = (installations: LinkedInstallation[]) => {
    error.hidden = true;
    drawLinks(installations);
  };
  const unlink = (installationId: number) => {
    api.unlink(installationId).then(showLinks, showError);
  };
  let repositoryImages = initial.repositoryImages;
  const images: ImageControls = {
    current: (repository) => repositoryImages[repository] ?? "",
    placeholder: initial.defaultImage,
    save: (repository, image) =>
      api.setRepositoryImage(repository, image).then(
        (saved) => {
          error.hidden = true;
          repositoryImages = saved;
          return saved[repository] ?? "";
        },
        (failure: unknown) => {
          showError(failure);
          return undefined;
        },
      ),
  };

  const showStatus = (value: typeof initial.status) => {
    status.textContent = statusLabel(value);
    status.dataset.status = value;
  };

  showStatus(initial.status);
  drawLinks(initial.links);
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
      <div class="brand">Backyard</div>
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

const SUGGESTIONS_ID = "image-suggestions";

/** Per-repository default image: what is saved, the fallback, and how to save. */
interface ImageControls {
  current(repository: string): string;
  placeholder: string;
  /** Resolves to the saved value, or nothing if saving failed. */
  save(repository: string, image: string | null): Promise<string | undefined>;
}

function suggestions(images: string[]): HTMLDataListElement {
  const list = element("datalist", "");
  list.id = SUGGESTIONS_ID;
  for (const image of images) {
    const option = element("option", "");
    option.value = image;
    list.append(option);
  }
  return list;
}

function repositoryRow(
  repository: string,
  images: ImageControls,
  workflowPanel: HTMLElement,
): HTMLElement {
  const name = element("span", "repository-name", repository);
  name.dataset.repository = "";

  const input = element("input", "");
  input.type = "text";
  input.spellcheck = false;
  input.value = images.current(repository);
  input.placeholder = images.placeholder;
  input.setAttribute("list", SUGGESTIONS_ID);
  input.setAttribute("aria-label", `Default image for ${repository}`);
  input.dataset.imageFor = repository;

  const form = element("form", "image-form");
  form.append(input, element("button", "secondary", "Save"));
  form.addEventListener("submit", (event) => {
    event.preventDefault();
    const image = input.value.trim();
    images.save(repository, image === "" ? null : image).then((saved) => {
      if (saved !== undefined) input.value = saved;
    });
  });

  const row = element("li", "repository");
  row.append(name, form, workflowPanel);
  return row;
}

function linkList(
  installations: LinkedInstallation[],
  unlink: (installationId: number) => void,
  images: ImageControls,
  workflows: WorkflowChecks,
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
      const panel = workflows.panel(installation.installationId, name);
      repositories.append(repositoryRow(name, images, panel));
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
