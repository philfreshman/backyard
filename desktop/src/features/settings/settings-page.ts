import type {
    EngineApi,
    GuideApi,
    NotificationApi,
    ProblemReportApi,
    PullRequestApi,
    SavedLogsApi,
    SpaceLimitApi,
    UpdateApi,
    UpdateView,
} from "../../api";
import { fromMarkup, required } from "../../shared/dom";
import type { Page } from "../../shared/page";
import { UpdateSettings } from "../updates/updates";
import { type EngineSettings, mountEngineSettings } from "./engine-settings";
import { NotificationSettingsCard } from "./notification-settings";
import { ProblemReportCard } from "./problem-report";
import { PullRequestSettings } from "./pull-request-settings";
import { SavedLogsCard } from "./saved-logs-settings";
import { SpaceLimitCard } from "./space-limit";

type SettingsApi = EngineApi &
    UpdateApi &
    NotificationApi &
    SavedLogsApi &
    SpaceLimitApi &
    PullRequestApi &
    ProblemReportApi &
    Pick<GuideApi, "onWindowShown">;

/** The page with the settings, one card for each topic. */
export class SettingsPage implements Page {
    private readonly engine: HTMLElement;
    private readonly updates: UpdateSettings;
    private readonly pullRequests: PullRequestSettings;
    private readonly spaceLimit: SpaceLimitCard;
    /** The cards that only read their settings while someone can see them. */
    private readonly cards: Page[];
    private isPageShown = false;
    private isWindowShown = true;
    private isEngineLoaded = false;
    private engineSettings: EngineSettings | undefined;

    constructor(
        page: HTMLElement,
        private readonly api: SettingsApi,
        /** The linked ones, each with its own choice about notifications. */
        repositories: () => string[],
    ) {
        page.replaceChildren(layout());
        this.engine = required(page, "[data-settings]");
        this.updates = new UpdateSettings(required(page, "[data-updates]"), api);
        this.pullRequests = new PullRequestSettings(required(page, "[data-pull-requests]"), api);
        this.spaceLimit = new SpaceLimitCard(required(page, "[data-space-limit]"), api, () =>
            this.engineSettings?.maximumChanged(),
        );
        this.cards = [
            this.spaceLimit,
            new NotificationSettingsCard(required(page, "[data-notifications]"), api, repositories),
            new SavedLogsCard(required(page, "[data-saved-logs]"), api),
        ];
        void new ProblemReportCard(required(page, "[data-problem-report]"), api);
    }

    async listen(): Promise<void> {
        document.addEventListener("visibilitychange", () => this.comeBack());
        await this.spaceLimit.listen();
        await this.api.onWindowShown((isShown) => {
            this.isWindowShown = isShown;
            this.comeBack();
        });
    }

    setShown(isShown: boolean): void {
        this.isPageShown = isShown;
        for (const card of this.cards) card.setShown(isShown);
        if (!isShown) return;
        this.loadEngine();
        void this.pullRequests.refresh();
    }

    showUpdate(view: UpdateView): void {
        this.updates.show(view);
    }

    focusUpdates(): void {
        this.updates.focus();
    }

    private readonly isVisible = () => this.isPageShown && this.isWindowShown && !document.hidden;

    /** Nobody looked for updates of images while nobody could see them. */
    private comeBack(): void {
        if (this.isVisible()) this.loadEngine();
    }

    /** Asks the engine when the page is first opened. From then on, its card follows it. */
    private loadEngine(): void {
        if (this.isEngineLoaded) {
            // Nobody tells the window that a job has started in one.
            this.engineSettings?.refreshImages();
            return;
        }
        this.isEngineLoaded = true;
        mountEngineSettings(this.engine, this.api, this.isVisible).then(
            (engineSettings) => {
                this.engineSettings = engineSettings;
            },
            (error: unknown) => {
                this.engine.textContent = `Could not load settings: ${String(error)}`;
            },
        );
    }
}

const layout = () =>
    fromMarkup(`
    <header><h1>Settings</h1></header>
    <section class="card" data-updates hidden></section>
    <div data-settings></div>
    <section class="card" data-space-limit></section>
    <section class="card" data-notifications></section>
    <section class="card" data-saved-logs></section>
    <section class="card" data-pull-requests hidden></section>
    <section class="card" data-problem-report></section>`);
