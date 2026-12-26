import type {
    DashboardState,
    DesktopApi,
    EngineApi,
    GithubLogApi,
    GuideApi,
    GuideSnapshot,
    JobHistoryApi,
    JobLogApi,
    LinkedInstallation,
    NotificationApi,
    ProblemReportApi,
    SavedLogsApi,
    UpdateApi,
} from "../api";
import { type GuideStart, SetupGuide } from "../features/guide/guide";
import { JobHistoryPage } from "../features/runs/job-history";
import { mountEngineSettings } from "../features/settings/engine-settings";
import { NotificationSettingsCard } from "../features/settings/notification-settings";
import { ProblemReportCard } from "../features/settings/problem-report";
import { PullRequestSettings } from "../features/settings/pull-request-settings";
import { SavedLogsCard } from "../features/settings/saved-logs-settings";
import { followUpdates } from "../features/updates/updates";
import { WorkflowChecks } from "../features/workflows/workflows";
import { element, required } from "../shared/dom";
import { statusLabel } from "./status";

/** Renders the app (dashboard, runs, setup guide and settings) into `root` and keeps it up to date. */
export async function mountDashboard(
    root: HTMLElement,
    api: DesktopApi &
        EngineApi &
        GuideApi &
        UpdateApi &
        JobHistoryApi &
        JobLogApi &
        GithubLogApi &
        NotificationApi &
        ProblemReportApi &
        SavedLogsApi,
): Promise<void> {
    const [initial, guideSnapshot] = await Promise.all([
        api.dashboard(),
        // The dashboard is worth more than the guide, so it also starts without one.
        api.guide().catch(() => null),
    ]);
    root.replaceChildren(layout(initial.deviceId), suggestions(initial.suggestedImages));

    const status = required(root, "[data-status]");
    const links = required(root, "[data-links]");
    const error = required(root, "[data-error]");

    const showError = (message: unknown) => {
        error.textContent = String(message);
        error.hidden = false;
    };
    const workflows = new WorkflowChecks(api, () => history.showCannotAsk(workflows.cannotAsk()));
    let currentLinks = initial.links;
    // Drawing the list checks its workflows. That waits until someone looks, since the guide
    // checks the one it is about itself.
    let isDashboardSeen = guideSnapshot?.view !== "open";
    const drawLinks = (installations: LinkedInstallation[]) => {
        currentLinks = installations;
        if (!isDashboardSeen) return;
        workflows.keepOnly(installations);
        links.replaceChildren(...linkList(installations, unlink, images, workflows));
    };
    const showLinks = (installations: LinkedInstallation[]) => {
        error.hidden = true;
        drawLinks(installations);
        guide?.showLinks(installations);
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
        guide?.showStatus(value);
    };
    const showLinkError = (message: string) => {
        showError(message);
        guide?.showLinkError(message);
    };

    void new ProblemReportCard(required(root, "[data-problem-report]"), api);
    const pullRequests = new PullRequestSettings(required(root, "[data-pull-requests]"), api);
    const history = new JobHistoryPage(required(root, '[data-page="runs"]'), api, () =>
        navigation.openWithFocus("dashboard"),
    );
    const notifications = new NotificationSettingsCard(
        required(root, "[data-notifications]"),
        api,
        () => currentLinks.flatMap(({ repositories }) => repositories),
    );
    const savedLogs = new SavedLogsCard(required(root, "[data-saved-logs]"), api);
    const navigation = new Navigation(root, (page) => {
        history.setShown(page === "runs");
        notifications.setShown(page === "settings");
        savedLogs.setShown(page === "settings");
        guide?.setShown(page === "guide");
        if (page === "settings") {
            loadSettings(root, api);
            void pullRequests.refresh();
        }
        if (page === "guide") guide?.resume().catch(() => {});
        if (page === "dashboard") drawBanner(root, guide);
        // The runs page explains with these checks why a workflow's runs are missing there.
        if ((page !== "dashboard" && page !== "runs") || isDashboardSeen) return;
        isDashboardSeen = true;
        drawLinks(currentLinks);
    });
    const guide =
        guideSnapshot &&
        createGuide(root, api, guideSnapshot, initial, {
            onLeave: () => navigation.openWithFocus("dashboard"),
            onLinks: (installations) => drawLinks(installations),
            onProgress: () => drawBanner(root, guide),
        });

    showStatus(initial.status);
    drawLinks(initial.links);
    required(root, "[data-link-repository]").addEventListener("click", () => {
        api.startLink().catch(showError);
    });

    const openClickedJob = async () => {
        const jobId = await api.takeJobToOpen();
        if (jobId === null) return;
        history.reveal(jobId);
        navigation.open("runs");
    };

    if (!guide) root.querySelector('[data-nav="guide"]')?.remove();
    required(root, "[data-continue-guide]").addEventListener("click", () => {
        navigation.openWithFocus("guide");
    });
    required(root, "[data-dismiss-guide]").addEventListener("click", () => {
        guide?.dismiss().then(() => drawBanner(root, guide), showError);
    });

    await Promise.all([
        api.onStatus(showStatus),
        api.onLinks(showLinks),
        api.onLinkError(showLinkError),
        guide?.listen(),
        history.listen(),
        // The dashboard also works without knowing about updates.
        followUpdates(root, api, () => navigation.open("settings")).catch(() => {}),
    ]);
    navigation.open(guide?.view === "open" ? "guide" : "dashboard");
    // Only now, so that the page above doesn't replace the job. A click on a notification may have
    // started the app, or come while it was loading.
    api.onJobToOpen(() => void openClickedJob().catch(showError))
        .then(openClickedJob)
        .catch(showError);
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
        <a class="nav" href="#runs" data-nav="runs">Runs</a>
        <a class="nav" href="#guide" data-nav="guide">Setup guide</a>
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
          <h1 tabindex="-1">Dashboard</h1>
          <p class="hint">Runs you trigger execute here. Everything else falls back to GitHub.</p>
        </div>
        <button class="primary" type="button" data-link-repository>Link repository</button>
      </header>
      <p class="error" role="alert" data-error hidden></p>
      <section class="card" aria-label="Update" data-update-banner hidden>
        <p></p>
        <button class="secondary" type="button">Show update</button>
      </section>
      <section class="card" aria-label="Setup guide" data-guide-banner hidden>
        <p>Your first job hasn't run on this machine yet. The setup guide goes on where you left it.</p>
        <div class="actions">
          <button class="primary" type="button" data-continue-guide>Continue setup</button>
          <button class="secondary" type="button" data-dismiss-guide>Dismiss</button>
        </div>
      </section>
      <section>
        <h2>Linked repositories</h2>
        <div class="links" data-links></div>
      </section>
    </main>
    <main class="content" data-page="runs" hidden></main>
    <main class="content" data-page="guide" hidden></main>
    <main class="content" data-page="settings" hidden>
      <header><h1>Settings</h1></header>
      <section class="card" data-updates hidden></section>
      <div data-settings></div>
      <section class="card" data-notifications></section>
      <section class="card" data-saved-logs></section>
      <section class="card" data-pull-requests hidden></section>
      <section class="card" data-problem-report></section>
    </main>`;
    const fragment = template.content;
    required(fragment, "[data-device-id]").textContent = deviceId;
    return fragment;
}

type Page = "dashboard" | "runs" | "guide" | "settings";

/** Switches pages, from the sidebar or from a button on another page. */
class Navigation {
    constructor(
        private readonly root: HTMLElement,
        private readonly onOpen: (page: Page) => void,
    ) {
        for (const link of this.links()) {
            link.addEventListener("click", (event) => {
                event.preventDefault();
                this.open(link.dataset.nav as Page);
            });
        }
    }

    open(page: Page): void {
        for (const link of this.links()) {
            const isOpen = link.dataset.nav === page;
            link.classList.toggle("active", isOpen);
            if (isOpen) link.setAttribute("aria-current", "page");
            else link.removeAttribute("aria-current");
        }
        for (const section of this.root.querySelectorAll<HTMLElement>("[data-page]")) {
            section.hidden = section.dataset.page !== page;
        }
        this.onOpen(page);
    }

    /** For a button that disappears with its page, and would take the keyboard focus with it. */
    openWithFocus(page: Page): void {
        this.open(page);
        this.root.querySelector<HTMLElement>(`[data-page="${page}"] h1`)?.focus();
    }

    private links(): NodeListOf<HTMLElement> {
        return this.root.querySelectorAll<HTMLElement>("[data-nav]");
    }
}

function createGuide(
    root: HTMLElement,
    api: DesktopApi & EngineApi & GuideApi,
    guide: GuideSnapshot,
    { links, status }: DashboardState,
    listeners: Pick<GuideStart, "onLeave" | "onLinks" | "onProgress">,
): SetupGuide {
    const page = required(root, '[data-page="guide"]');
    return new SetupGuide(page, api, { guide, links, status, ...listeners });
}

/** Offers to go on with a guide that was set aside. */
function drawBanner(root: HTMLElement, guide: SetupGuide | null): void {
    required(root, "[data-guide-banner]").hidden = !guide?.isUnfinished;
}

/** Loads the settings (and checks the engine) when they are first opened. */
function loadSettings(root: HTMLElement, api: EngineApi): void {
    const container = required(root, "[data-settings]");
    if (container.dataset.loaded !== undefined) return;
    container.dataset.loaded = "";
    mountEngineSettings(container, api).catch((error: unknown) => {
        container.textContent = `Could not load settings: ${String(error)}`;
    });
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
