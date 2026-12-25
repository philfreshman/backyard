// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type {
    ConnectionStatus,
    DashboardState,
    DesktopApi,
    EngineApi,
    EngineStatus,
    GithubLogApi,
    GuideApi,
    GuideSnapshot,
    GuideView,
    JobHistoryApi,
    JobLogApi,
    LinkedInstallation,
    NotificationApi,
    ProblemReportApi,
    RepositoryCheck,
    SavedLogsApi,
    UpdateApi,
} from "../src/api";
import { mountDashboard } from "../src/dashboard";
import { FakeImages } from "./support/images";
import { FakeJobHistory, pastJob } from "./support/job-history";
import { FakeJobLogs } from "./support/job-log";
import { FakeNotifications } from "./support/notifications";
import { problemReportApi } from "./support/problem-report";
import { FakePullRequests } from "./support/pull-requests";
import { FakeSavedLogs } from "./support/saved-logs";
import { FakeUpdates, offer } from "./support/updates";

const engineStatus: EngineStatus = {
    choice: { mode: "auto" },
    engines: [{ kind: "orbstack", label: "OrbStack", socket: "/o.sock" }],
    socket: "/o.sock",
    health: { state: "healthy", product: "OrbStack", version: "27.3.1", apiVersion: "1.47" },
};

class FakeApi extends FakePullRequests implements DesktopApi, EngineApi, GuideApi {
    engineStatus = vi.fn(async () => engineStatus);
    setEngine = vi.fn(async () => engineStatus);
    imageCache = vi.fn(async () => ({ images: [], totalSize: 0 }));
    pruneImages = vi.fn(async () => ({ spaceReclaimed: 0 }));
    async onImagesChanged() {}
    private readonly images = new FakeImages();
    imageCatalogue = this.images.imageCatalogue;
    imagePulls = this.images.imagePulls;
    downloadImage = this.images.downloadImage;
    cancelImageDownload = this.images.cancelImageDownload;
    async onImageProgress() {}
    cacheSizes = vi.fn(async () => ({
        tools: { volumes: 0, size: 0 },
        gitAndPackages: { volumes: 0, size: 0 },
    }));
    clearCache = vi.fn(async () => ({ removed: 0, inUse: 0 }));
    async onCachesChanged() {}
    state: DashboardState = {
        status: "offline",
        deviceId: "device-123",
        links: [],
        repositoryImages: {},
        defaultImage: "ghcr.io/catthehacker/ubuntu:act-24.04",
        suggestedImages: [
            "ghcr.io/catthehacker/ubuntu:act-24.04",
            "ghcr.io/catthehacker/ubuntu:full-24.04",
        ],
    };
    setRepositoryImage = vi.fn(async (repository: string, image: string | null) => {
        const images = { ...this.state.repositoryImages };
        if (image) images[repository] = image;
        else delete images[repository];
        this.state.repositoryImages = images;
        return images;
    });
    checkWorkflows = vi.fn(async (): Promise<RepositoryCheck> => ({
        state: "not_set_up",
        workflows: [],
        starter: null,
    }));
    proposeWorkflow = vi.fn(async () => Promise.reject("not expected"));
    editWorkflowOnGithub = vi.fn(async () => Promise.reject("not expected"));
    previewForClaude = vi.fn(async () => Promise.reject("not expected"));
    askClaude = vi.fn(async () => Promise.reject("not expected"));
    cancelClaude = vi.fn(async () => {});
    editClaudeProposalOnGithub = vi.fn(async () => Promise.reject("not expected"));
    createWorkflowOnGithub = vi.fn(async () => Promise.reject("not expected"));
    startLink = vi.fn(async () => {});
    unlink = vi.fn(async (installationId: number) => {
        this.state.links = this.state.links.filter((l) => l.installationId !== installationId);
        return this.state.links;
    });
    refreshLinks = vi.fn(async () => this.state.links);
    guideState: GuideSnapshot = {
        revision: 1,
        view: "closed",
        repository: null,
        firstJobRan: false,
        run: null,
        worker: null,
        image: { name: "ready" },
    };
    guide = vi.fn(async () => this.guideState);
    showGuide = vi.fn(async (view: GuideView) => {
        this.guideState = { ...this.guideState, revision: this.guideState.revision + 1, view };
        return this.guideState;
    });
    chooseGuideRepository = vi.fn(async () => this.guideState);
    guideListener?: (guide: GuideSnapshot) => void;
    async onGuide(listener: (guide: GuideSnapshot) => void) {
        this.guideListener = listener;
    }
    async onWindowShown() {}
    fetchDefaultImage = vi.fn(async () => {});
    engineOptions = vi.fn(async () => []);
    startEngine = vi.fn(async () => {});
    openInstallPage = vi.fn(async () => {});
    openOnGithub = vi.fn(async () => {});
    statusListener?: (status: ConnectionStatus) => void;
    linksListener?: (links: LinkedInstallation[]) => void;
    errorListener?: (message: string) => void;

    async dashboard() {
        return structuredClone(this.state);
    }
    async onStatus(listener: (status: ConnectionStatus) => void) {
        this.statusListener = listener;
    }
    async onLinks(listener: (links: LinkedInstallation[]) => void) {
        this.linksListener = listener;
    }
    async onLinkError(listener: (message: string) => void) {
        this.errorListener = listener;
    }
}

let api: FakeApi &
    UpdateApi &
    JobHistoryApi &
    JobLogApi &
    GithubLogApi &
    NotificationApi &
    ProblemReportApi &
    SavedLogsApi;
let history: FakeJobHistory;
let notifications: FakeNotifications;
let updates: FakeUpdates;
let root: HTMLElement;

beforeEach(() => {
    updates = new FakeUpdates();
    history = new FakeJobHistory();
    notifications = new FakeNotifications();
    api = Object.assign(
        new FakeApi(),
        updates.api,
        history.api,
        new FakeJobLogs().api,
        notifications.api,
        new FakeSavedLogs().api,
        problemReportApi(),
    );
    document.body.innerHTML = "";
    root = document.createElement("div");
    document.body.append(root);
});

const text = (selector: string) => root.querySelector(selector)?.textContent?.trim();
const repositoryNames = () =>
    [...root.querySelectorAll("[data-repository]")].map((item) => item.textContent?.trim());
const button = (name: string) =>
    [...root.querySelectorAll("button")].find((b) => b.textContent?.trim() === name);
const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

describe("dashboard", () => {
    it("shows the connection status and follows changes", async () => {
        await mountDashboard(root, api);
        expect(text("[data-status]")).toBe("Offline");

        api.statusListener?.("online");

        expect(text("[data-status]")).toBe("Online");
        expect(root.querySelector("[data-status]")?.getAttribute("data-status")).toBe("online");
    });

    it("shows the sign-in for pull requests in the settings, as it is when they open", async () => {
        await mountDashboard(root, api);
        api.pullRequestAccess.mockResolvedValue({ state: "signedIn", login: "octo" });

        root.querySelector<HTMLElement>('[data-nav="settings"]')?.click();
        await flush();

        expect(text("[data-pull-requests]")).toMatch(/Signed in as octo/);
    });

    it("has a page with the jobs of this machine, which follows them", async () => {
        await mountDashboard(root, api);
        expect(api.jobHistory).not.toHaveBeenCalled();

        root.querySelector<HTMLElement>('[data-nav="runs"]')?.click();
        history.report([pastJob(1)]);
        await flush();

        const page = root.querySelector<HTMLElement>('[data-page="runs"]');
        expect(page?.hidden).toBe(false);
        expect(page?.querySelectorAll("tbody tr")).toHaveLength(1);
    });

    it("explains on the runs page which workflows can't ask, and leads to them", async () => {
        api.state.links = [{ installationId: 5, repositories: ["octo/one"] }];
        api.guideState = { ...api.guideState, view: "open" };
        const problems = [{ code: "no_id_token" as const, job: "pick", line: 3, detail: null }];
        api.checkWorkflows.mockResolvedValue({
            state: "needs_fix",
            workflows: [
                {
                    name: "deploy.yml",
                    outcome: { checked: { state: "needs_fix", problems, jobs: [] } },
                    setup: null,
                },
            ],
            starter: null,
        });
        await mountDashboard(root, api);

        root.querySelector<HTMLElement>('[data-nav="runs"]')?.click();
        await flush();
        expect(text("[data-cannot-ask] li")).toBe('deploy.yml in octo/one, job "pick"');

        button("Show the workflows")?.click();
        expect(root.querySelector<HTMLElement>('[data-page="dashboard"]')?.hidden).toBe(false);
        expect(document.activeElement?.textContent).toBe("Dashboard");
    });

    describe("notifications", () => {
        const openPage = () => root.querySelector<HTMLElement>("[data-page]:not([hidden])");
        const focusedJob = () => (document.activeElement as HTMLElement).dataset.entry;

        beforeEach(() => {
            history.history.jobs = [pastJob(2), pastJob(1)];
        });

        it("opens the job whose notification is clicked", async () => {
            await mountDashboard(root, api);

            notifications.click(1);
            await flush();

            expect(openPage()?.dataset.page).toBe("runs");
            expect(focusedJob()).toBe("job-1");
        });

        it("opens the job when the click has started the app, instead of the guide", async () => {
            api.guideState = { ...api.guideState, view: "open" };
            notifications.click(1);

            await mountDashboard(root, api);
            await flush();

            expect(openPage()?.dataset.page).toBe("runs");
            expect(focusedJob()).toBe("job-1");
        });

        it("can be chosen in the settings for each linked repository", async () => {
            api.state.links = [
                { installationId: 1, repositories: ["octo/one"] },
                { installationId: 2, repositories: ["octo/two"] },
            ];
            await mountDashboard(root, api);

            root.querySelector<HTMLElement>('[data-nav="settings"]')?.click();
            await flush();

            const names = [...root.querySelectorAll("[data-notifications] label")];
            expect(names.map((name) => name.textContent)).toEqual(["octo/one", "octo/two"]);
        });
    });

    it("points to an update that needs the user, and to why no new runs come", async () => {
        const banner = () => root.querySelector<HTMLElement>("[data-update-banner]");
        await mountDashboard(root, api);
        expect(banner()?.hidden).toBe(true);

        updates.report({ offer, phase: { state: "waiting", oldWorker: false } });
        expect(banner()?.hidden).toBe(true);

        updates.report({ phase: { state: "finishing", jobs: 1, openRuns: 1 } });
        expect(banner()?.hidden).toBe(false);
        expect(text("[data-update-banner] p")).toMatch(/New runs go to GitHub until/);

        updates.report({ phase: { state: "available", place: "needsPermission" } });
        expect(text("[data-update-banner] p")).toMatch(/Backyard 0\.2\.0 is available/);

        button("Show update")?.click();
        const page = root.querySelector<HTMLElement>('[data-page="settings"]');
        expect(page?.hidden).toBe(false);
        expect(document.activeElement?.textContent).toBe("Updates");
    });

    it("points to an update that was refused, but not to a check that failed", async () => {
        await mountDashboard(root, api);

        updates.report({ problem: { kind: "check", detail: "no network" } });
        expect(root.querySelector<HTMLElement>("[data-update-banner]")?.hidden).toBe(true);

        updates.report({ problem: { kind: "refused", detail: "bad signature" } });
        expect(text("[data-update-banner] p")).toMatch(/Nothing was installed/);
    });

    it("starts when the app can't tell about updates", async () => {
        updates.api.updateState.mockRejectedValue("no such command");

        await mountDashboard(root, api);

        expect(text("[data-status]")).toBe("Offline");
        expect(root.querySelector<HTMLElement>("[data-updates]")?.hidden).toBe(true);
    });

    it("invites linking when nothing is linked", async () => {
        await mountDashboard(root, api);

        expect(text("[data-empty]")).toMatch(/No repositories linked yet/);
    });

    it("lists the repositories of each linked installation", async () => {
        api.state.links = [
            { installationId: 5, repositories: ["octo/one", "octo/two"] },
            { installationId: 9, repositories: [] },
        ];

        await mountDashboard(root, api);

        expect(repositoryNames()).toEqual(["octo/one", "octo/two"]);
        expect(root.querySelectorAll("[data-installation]")).toHaveLength(2);
        expect(text('[data-installation="9"]')).toMatch(/Installation 9/);
    });

    it("checks the workflows of each repository once", async () => {
        api.state.links = [{ installationId: 5, repositories: ["octo/one", "octo/two"] }];

        await mountDashboard(root, api);
        await flush(); // the refreshed links draw the list a second time

        expect(api.checkWorkflows.mock.calls).toEqual([
            [5, "octo/one"],
            [5, "octo/two"],
        ]);
        expect(root.querySelectorAll("[data-check-state]")).toHaveLength(2);
        expect(text("[data-check-state]")).toBe("Not set up");
    });

    it("refreshes the links from the worker on start", async () => {
        api.refreshLinks.mockResolvedValueOnce([{ installationId: 5, repositories: ["octo/new"] }]);

        await mountDashboard(root, api);
        await flush();

        expect(repositoryNames()).toEqual(["octo/new"]);
    });

    it("starts linking from the Link repository button", async () => {
        await mountDashboard(root, api);

        button("Link repository")?.click();

        expect(api.startLink).toHaveBeenCalledOnce();
    });

    it("unlinks an installation", async () => {
        api.state.links = [{ installationId: 5, repositories: ["octo/one"] }];
        await mountDashboard(root, api);

        button("Unlink")?.click();
        await flush();

        expect(api.unlink).toHaveBeenCalledWith(5);
        expect(repositoryNames()).toEqual([]);
    });

    it("shows links confirmed from a deep link", async () => {
        await mountDashboard(root, api);

        api.linksListener?.([{ installationId: 5, repositories: ["octo/one"] }]);

        expect(repositoryNames()).toEqual(["octo/one"]);
    });

    it("shows linking and unlinking errors", async () => {
        api.state.links = [{ installationId: 5, repositories: [] }];
        api.unlink.mockRejectedValueOnce("worker unreachable");
        await mountDashboard(root, api);

        api.errorListener?.("this link wasn't started from this app");
        expect(text("[data-error]")).toBe("this link wasn't started from this app");

        button("Unlink")?.click();
        await flush();
        expect(text("[data-error]")).toBe("worker unreachable");
    });

    it("renders repository names as text, not HTML", async () => {
        api.state.links = [{ installationId: 5, repositories: ["<img src=x onerror=alert(1)>"] }];

        await mountDashboard(root, api);

        expect(root.querySelector("img")).toBeNull();
    });

    it("shows the device ID", async () => {
        await mountDashboard(root, api);

        expect(text("[data-device-id]")).toBe("device-123");
    });

    it("opens the settings page from the sidebar and loads the engine status once", async () => {
        await mountDashboard(root, api);
        const nav = (page: string) => root.querySelector<HTMLElement>(`[data-nav="${page}"]`);
        const page = (name: string) => root.querySelector<HTMLElement>(`[data-page="${name}"]`);
        expect(page("settings")?.hidden).toBe(true);

        nav("settings")?.click();
        await flush();

        expect(page("settings")?.hidden).toBe(false);
        expect(page("dashboard")?.hidden).toBe(true);
        expect(text("[data-engine-socket]")).toBe("/o.sock");

        nav("dashboard")?.click();
        nav("settings")?.click();
        expect(api.engineStatus).toHaveBeenCalledOnce();
        expect(page("settings")?.hidden).toBe(false);
    });

    describe("setup guide", () => {
        const page = (name: string) => root.querySelector<HTMLElement>(`[data-page="${name}"]`);
        const shownPages = () =>
            [...root.querySelectorAll<HTMLElement>("[data-page]")]
                .filter((section) => !section.hidden)
                .map((section) => section.dataset.page);
        const banner = () => root.querySelector<HTMLElement>("[data-guide-banner]");
        const openFromSidebar = () =>
            root.querySelector<HTMLElement>('[data-nav="guide"]')?.click();

        // Its timers would go on after the test.
        afterEach(() => root.querySelector<HTMLElement>('[data-nav="dashboard"]')?.click());

        it("opens on the first start", async () => {
            api.guideState.view = "open";

            await mountDashboard(root, api);

            expect(shownPages()).toEqual(["guide"]);
            expect(page("guide")?.textContent).toMatch(/Container engine/);
        });

        it("stays out of the way of someone who is set up", async () => {
            await mountDashboard(root, api);

            expect(shownPages()).toEqual(["dashboard"]);
            expect(banner()?.hidden).toBe(true);
            expect(api.fetchDefaultImage).not.toHaveBeenCalled();
            expect(api.engineStatus).not.toHaveBeenCalled();
        });

        it("can be set aside and continued from the dashboard", async () => {
            api.guideState.view = "open";
            await mountDashboard(root, api);

            button("Finish later")?.click();
            await flush();
            expect(shownPages()).toEqual(["dashboard"]);
            expect(document.activeElement?.textContent).toBe("Dashboard");
            expect(banner()?.hidden).toBe(false);

            button("Continue setup")?.click();
            await flush();
            expect(api.showGuide).toHaveBeenLastCalledWith("open");
            expect(shownPages()).toEqual(["guide"]);
        });

        it("doesn't ask to continue once the first job ran", async () => {
            api.guideState.view = "setAside";
            await mountDashboard(root, api);
            expect(banner()?.hidden).toBe(false);

            api.guideListener?.({ ...api.guideState, revision: 2, firstJobRan: true });

            expect(banner()?.hidden).toBe(true);
        });

        it("can be dismissed for good", async () => {
            api.guideState.view = "setAside";
            await mountDashboard(root, api);

            button("Dismiss")?.click();
            await flush();

            expect(api.showGuide).toHaveBeenLastCalledWith("closed");
            expect(banner()?.hidden).toBe(true);
        });

        it("opens from the sidebar any time, without starting over", async () => {
            await mountDashboard(root, api);

            openFromSidebar();
            await flush();

            expect(shownPages()).toEqual(["guide"]);
            expect(api.showGuide).not.toHaveBeenCalled();
        });

        it("continues when it is opened from the sidebar after being set aside", async () => {
            api.guideState.view = "setAside";
            await mountDashboard(root, api);

            openFromSidebar();
            await flush();

            expect(api.showGuide).toHaveBeenLastCalledWith("open");
        });

        it("shows links and link errors that arrive while it is open", async () => {
            api.guideState.view = "open";
            await mountDashboard(root, api);
            await flush();

            api.errorListener?.("this link wasn't started from this app");
            expect(page("guide")?.textContent).toMatch(/this link wasn't started from this app/);

            api.linksListener?.([{ installationId: 5, repositories: ["octo/one", "octo/two"] }]);
            expect(page("guide")?.textContent).toMatch(/octo\/two/);
        });

        it("leaves the dashboard's workflow checks until the dashboard is shown", async () => {
            api.guideState.view = "open";
            api.state.links = [{ installationId: 5, repositories: ["octo/one", "octo/two"] }];
            await mountDashboard(root, api);
            await flush();
            expect(api.checkWorkflows).not.toHaveBeenCalled();

            root.querySelector<HTMLElement>('[data-nav="dashboard"]')?.click();

            expect(api.checkWorkflows).toHaveBeenCalledTimes(2);
        });

        it("never keeps the dashboard from starting", async () => {
            api.guide.mockRejectedValueOnce("unreadable");

            await mountDashboard(root, api);

            expect(shownPages()).toEqual(["dashboard"]);
            expect(root.querySelector('[data-nav="guide"]')).toBeNull();
        });
    });

    describe("repository images", () => {
        const imageInput = (repository: string) =>
            root.querySelector<HTMLInputElement>(`[data-image-for="${repository}"]`);
        const submit = (repository: string) => imageInput(repository)?.form?.requestSubmit();

        beforeEach(() => {
            api.state.links = [{ installationId: 5, repositories: ["octo/one", "octo/two"] }];
            api.state.repositoryImages = { "octo/two": "node:22" };
        });

        it("shows each repository's image, with the default as placeholder", async () => {
            await mountDashboard(root, api);

            expect(imageInput("octo/one")?.value).toBe("");
            expect(imageInput("octo/one")?.placeholder).toBe(
                "ghcr.io/catthehacker/ubuntu:act-24.04",
            );
            expect(imageInput("octo/two")?.value).toBe("node:22");
        });

        it("suggests the catthehacker images", async () => {
            await mountDashboard(root, api);

            const options = [...root.querySelectorAll("datalist option")].map((o) =>
                o.getAttribute("value"),
            );
            expect(options).toEqual(api.state.suggestedImages);
            expect(imageInput("octo/one")?.getAttribute("list")).toBe(
                root.querySelector("datalist")?.id,
            );
        });

        it("saves a repository's image", async () => {
            await mountDashboard(root, api);
            const input = imageInput("octo/one");
            if (input) input.value = "ghcr.io/catthehacker/ubuntu:full-24.04";

            submit("octo/one");
            await flush();

            expect(api.setRepositoryImage).toHaveBeenCalledWith(
                "octo/one",
                "ghcr.io/catthehacker/ubuntu:full-24.04",
            );
        });

        it("clears a repository's image back to the default", async () => {
            await mountDashboard(root, api);
            const input = imageInput("octo/two");
            if (input) input.value = "  ";

            submit("octo/two");
            await flush();

            expect(api.setRepositoryImage).toHaveBeenCalledWith("octo/two", null);
            expect(imageInput("octo/two")?.value).toBe("");
        });

        it("shows a refused image", async () => {
            api.setRepositoryImage.mockRejectedValueOnce('"bad image" is not an image reference');
            await mountDashboard(root, api);

            submit("octo/one");
            await flush();

            expect(text("[data-error]")).toBe('"bad image" is not an image reference');
        });
    });
});
