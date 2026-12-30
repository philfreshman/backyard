import type { AppApi, ConnectionStatus, LinkedInstallation, UpdateView } from "../api";
import { DashboardPage } from "../features/dashboard/dashboard-page";
import { SetupGuide } from "../features/guide/guide";
import { JobHistoryPage } from "../features/runs/job-history";
import { SettingsPage } from "../features/settings/settings-page";
import { Frame } from "./frame";
import { Navigation } from "./navigation";

/** Puts the pages of the window into `root`, connects them, and keeps them up to date. */
export async function mountApp(root: HTMLElement, api: AppApi): Promise<void> {
    const [initial, guideSnapshot] = await Promise.all([
        api.dashboard(),
        // The dashboard is worth more than the guide, so it also starts without one.
        api.guide().catch(() => null),
    ]);
    const frame = new Frame(root, initial.deviceId);
    const navigation = new Navigation(root);
    const openDashboard = () => navigation.openWithFocus("dashboard");

    const showLinks = (links: LinkedInstallation[]) => {
        dashboard.showLinks(links);
        guide?.showLinks(links);
    };
    const showLinkError = (message: string) => {
        dashboard.showError(message);
        guide?.showLinkError(message);
    };
    const showStatus = (status: ConnectionStatus) => {
        frame.showStatus(status);
        guide?.showStatus(status);
    };
    const showUpdate = (view: UpdateView) => {
        settings.showUpdate(view);
        dashboard.showUpdate(view);
    };

    const runs = new JobHistoryPage(frame.page("runs"), api, openDashboard);
    const dashboard = new DashboardPage(frame.page("dashboard"), api, initial, {
        onLinks: showLinks,
        onChecks: (cannotAsk) => runs.showCannotAsk(cannotAsk),
        onContinueGuide: () => navigation.openWithFocus("guide"),
        onDismissGuide: async () => guide?.dismiss(),
        onShowUpdate: () => {
            navigation.open("settings");
            settings.focusUpdates();
        },
    });
    const settings = new SettingsPage(frame.page("settings"), api, () => dashboard.repositories);
    const offerGuide = () => dashboard.offerGuide(guide?.isUnfinished ?? false);
    const guide =
        guideSnapshot &&
        new SetupGuide(
            frame.page("guide"),
            api,
            { ...initial, guide: guideSnapshot },
            {
                onLeave: openDashboard,
                onLinks: (links) => dashboard.takeLinks(links),
                onProgress: offerGuide,
            },
        );

    navigation.add("dashboard", dashboard);
    navigation.add("runs", {
        setShown: (isShown) => {
            runs.setShown(isShown);
            // The checks of the dashboard's list explain why a workflow's runs are missing here.
            if (isShown) dashboard.startChecks();
        },
    });
    navigation.add("settings", settings);
    if (guide) navigation.add("guide", guide);
    else frame.removeGuideLink();

    showStatus(initial.status);
    offerGuide();
    // An open guide checks the repository that it is about itself. The others wait until someone looks.
    if (guide?.view !== "open") dashboard.startChecks();

    await Promise.all([
        api.onStatus(showStatus),
        api.onLinks(showLinks),
        api.onLinkError(showLinkError),
        api.onSuggestedImages((images) => dashboard.suggestImages(images)),
        guide?.listen(),
        settings.listen(),
        runs.listen(),
        // The window also works without knowing about updates.
        followUpdates(api, showUpdate).catch(() => {}),
    ]);
    navigation.open(guide?.view === "open" ? "guide" : "dashboard");

    const openClickedJob = async () => {
        const jobId = await api.takeJobToOpen();
        if (jobId === null) return;
        runs.reveal(jobId);
        navigation.open("runs");
    };
    const showError = (failure: unknown) => dashboard.showError(failure);
    // Only now, so that the page above doesn't replace the job. A click on a notification may have
    // started the app, or come while it was loading.
    api.onJobToOpen(() => void openClickedJob().catch(showError))
        .then(openClickedJob)
        .catch(showError);
    // The worker knows best: drop links that were uninstalled or moved, and fill in repositories.
    api.refreshLinks().then(showLinks, () => {});
}

async function followUpdates(api: AppApi, show: (view: UpdateView) => void): Promise<void> {
    await api.onUpdate(show);
    show(await api.updateState());
}
