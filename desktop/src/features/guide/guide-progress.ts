import type {
    ChosenRepository,
    ConnectionStatus,
    DeviceApi,
    EngineApi,
    EngineKind,
    EngineOption,
    EngineStatus,
    GuideApi,
    GuideSnapshot,
    GuideView,
    LinkedInstallation,
    WorkflowApi,
} from "../../api";
import { Poller } from "../../shared/polling";
import type { EngineStart } from "./guide-engine";
import { currentStep, engineAnswers, type GuideFacts } from "./guide-steps";

export type GuideProgressApi = GuideApi &
    Pick<EngineApi, "engineStatus" | "setEngine"> &
    Pick<DeviceApi, "startLink" | "refreshLinks"> &
    Pick<WorkflowApi, "checkWorkflows">;

const SECOND = 1000;
const SLOW_START = 60 * SECOND;
const inSeconds = (...delays: number[]) => delays.map((delay) => delay * SECOND);

// The engine is asked on this machine, so that costs nothing.
const ENGINE_SEARCH = { delays: inSeconds(3) };
const ENGINE_WATCH = { delays: inSeconds(30) };
const IMAGE_RETRY = { delays: inSeconds(30, 60, 120, 300) };
// These cost GitHub requests, which all repositories of an installation share.
const LINKS_REFRESH = { delays: inSeconds(5, 10, 20, 40, 60), minGap: 5 * SECOND };
const WORKFLOW_CHECK = { delays: inSeconds(15, 30, 60, 120, 300), minGap: 10 * SECOND };

/** Everything that the guide shows. It is replaced and never changed in place. */
export interface GuideState extends GuideFacts {
    status: ConnectionStatus;
    engineError: string | null;
    options: EngineOption[];
    start: EngineStart | null;
    linksError: string | null;
    github: { isWaiting: boolean; error: string | null };
    workflowError: string | null;
    /** The pull request with the changed workflow, until the change is on the default branch. */
    pullRequest: number | null;
}

export interface GuideStart {
    guide: GuideSnapshot;
    links: LinkedInstallation[];
    status: ConnectionStatus;
}

export interface GuideProgressEvents {
    /** `state` is another one now. */
    onChange(): void;
    /** The guide learned of repositories that the dashboard should show too. */
    onLinks(links: LinkedInstallation[]): void;
    /** `isUnfinished` may have changed. */
    onProgress(): void;
}

const NO_WORKFLOWS = { workflows: null, workflowError: null, pullRequest: null };

/** What the guide knows about the steps. It keeps asking for news while someone looks at it. */
export class GuideProgress {
    private current: GuideState;
    /** The engine that was last asked for the image. Another one has its own images. */
    private imageSocket: string | null = null;

    private isPageShown = false;
    private isWindowShown = true;

    private readonly engineSearch = new Poller(() => this.askEngine(), ENGINE_SEARCH);
    private readonly engineWatch = new Poller(() => this.askEngine(), ENGINE_WATCH);
    private readonly imageFetch = new Poller(() => this.fetchImage(), IMAGE_RETRY);
    private readonly linksRefresh = new Poller(() => this.refreshLinks(), LINKS_REFRESH);
    private workflowCheck = new Poller(() => this.checkWorkflows(), WORKFLOW_CHECK);

    constructor(
        private readonly api: GuideProgressApi,
        start: GuideStart,
        private readonly events: GuideProgressEvents,
    ) {
        this.current = {
            guide: start.guide,
            links: start.links,
            status: start.status,
            engine: null,
            engineError: null,
            options: [],
            start: null,
            linksError: null,
            github: { isWaiting: false, error: null },
            isChoosingRepository: false,
            ...NO_WORKFLOWS,
        };
    }

    get state(): Readonly<GuideState> {
        return this.current;
    }

    get repositories(): ChosenRepository[] {
        return this.state.links.flatMap(({ installationId, repositories }) =>
            repositories.map((name) => ({ installationId, name })),
        );
    }

    async listen(): Promise<void> {
        document.addEventListener("visibilitychange", () => this.updatePolling());
        // Back from the browser, where the user may just have committed the file.
        window.addEventListener("focus", () => this.workflowCheck.startOver());
        await Promise.all([
            this.api.onGuide((guide) => this.take(guide)),
            this.api.onWindowShown((isShown) => {
                this.isWindowShown = isShown;
                this.updatePolling();
            }),
        ]);
    }

    /** The page was opened, or another one covers it. */
    setShown(isShown: boolean): void {
        this.isPageShown = isShown;
        this.updatePolling();
    }

    async changeView(view: GuideView): Promise<void> {
        this.take(await this.api.showGuide(view));
    }

    showLinks(links: LinkedInstallation[]): void {
        this.update({ links, linksError: null, github: { isWaiting: false, error: null } });
    }

    showLinkError(error: string): void {
        this.update({ github: { isWaiting: false, error } });
    }

    showStatus(status: ConnectionStatus): void {
        this.update({ status });
    }

    async startEngine({ kind, label }: EngineOption): Promise<void> {
        const { start } = this.state;
        if (start?.kind === kind && start.error === null && !start.isSlow) return;
        this.update({ start: { kind, label, error: null, isSlow: false } });
        const slowTimer = setTimeout(() => this.updateStart(kind, { isSlow: true }), SLOW_START);
        try {
            await this.api.startEngine(kind);
            this.engineSearch.startOver();
        } catch (error) {
            clearTimeout(slowTimer);
            this.updateStart(kind, { error: String(error) });
        }
    }

    async useAnyEngine(): Promise<void> {
        this.update({ engine: await this.api.setEngine({ mode: "auto" }) });
    }

    async connectGithub(): Promise<void> {
        await this.api.startLink();
        this.update({ github: { isWaiting: true, error: null } });
    }

    async choose(repository: ChosenRepository): Promise<void> {
        const guide = await this.api.chooseGuideRepository(repository);
        // Not announced yet: together with the old repository, it would check that one's workflows.
        this.current = { ...this.current, isChoosingRepository: false };
        this.take(guide);
    }

    chooseAnother(): void {
        this.update({ isChoosingRepository: true });
    }

    /** The user took a changed file to GitHub, so a commit is likely to follow. */
    checkWorkflowsSoon(): void {
        this.workflowCheck.startOver();
    }

    waitForMerge(repository: ChosenRepository, pullRequest: number): void {
        // The answer may come after the user went on to another repository.
        if (!this.isChosen(repository)) return;
        this.checkWorkflowsSoon();
        this.update({ pullRequest });
    }

    private update(news: Partial<GuideState>): void {
        this.current = { ...this.current, ...news };
        this.events.onChange();
        this.updatePolling();
    }

    /** Takes over a snapshot, unless a newer one has overtaken it. */
    private take(guide: GuideSnapshot): void {
        const { guide: before } = this.state;
        if (guide.revision < before.revision) return;
        const isSameOne = isSameRepository(before.repository, guide.repository);
        if (!isSameOne) this.restartWorkflowCheck();
        // The likely reason is an engine that was stopped.
        if (guide.image.name === "failed" && before.image.name !== "failed") {
            this.engineWatch.startOver();
        }
        this.update({ guide, ...(isSameOne ? {} : NO_WORKFLOWS) });
        this.events.onProgress();
    }

    /** A check of the repository before may still be running, and would hold up the first of the new one. */
    private restartWorkflowCheck(): void {
        this.workflowCheck.setActive(false);
        this.workflowCheck = new Poller(() => this.checkWorkflows(), WORKFLOW_CHECK);
    }

    private isChosen(repository: ChosenRepository): boolean {
        return isSameRepository(repository, this.state.guide.repository);
    }

    private updatePolling(): void {
        const { state } = this;
        const isVisible = this.isPageShown && this.isWindowShown && !document.hidden;
        const isWanted = isVisible && !state.guide.firstJobRan;
        const step = currentStep(state);
        const hasEngine = engineAnswers(state);
        this.engineSearch.setActive(isWanted && !hasEngine);
        this.engineWatch.setActive(isWanted && hasEngine);
        this.imageFetch.setActive(isWanted && hasEngine && !this.hasImage());
        this.linksRefresh.setActive(
            isWanted && step === "repository" && this.repositories.length === 0,
        );
        this.workflowCheck.setActive(isWanted && step === "workflow");
    }

    private hasImage(): boolean {
        const { guide, engine } = this.state;
        return guide.image.name === "ready" && this.imageSocket === engine?.socket;
    }

    private async askEngine(): Promise<void> {
        const news: Partial<GuideState> = {};
        try {
            const [engine, options] = await Promise.all([
                this.engineStatus(),
                this.api.engineOptions(),
            ]);
            Object.assign(news, { engine, options, engineError: null });
        } catch (error) {
            news.engineError = `Backyard can't look for an engine: ${String(error)}`;
        }
        if (engineAnswers({ ...this.state, ...news })) news.start = null;
        this.update(news);
    }

    /**
     * Asks a second time before it gives up an engine that answered until now. One that unpacks an
     * image can be too busy for once, and going back a step would lose what the user ticked.
     */
    private async engineStatus(): Promise<EngineStatus> {
        const engine = await this.api.engineStatus();
        const isLost = engineAnswers(this.state) && !engineAnswers({ engine });
        return isLost ? this.api.engineStatus() : engine;
    }

    private async fetchImage(): Promise<void> {
        const socket = this.state.engine?.socket ?? null;
        await this.api.fetchDefaultImage();
        this.imageSocket = socket;
        this.updatePolling();
    }

    private async refreshLinks(): Promise<void> {
        try {
            const links = await this.api.refreshLinks();
            this.events.onLinks(links);
            this.update({ links, linksError: null });
        } catch (error) {
            this.update({ linksError: `The repositories could not be read: ${String(error)}` });
        }
    }

    private async checkWorkflows(): Promise<void> {
        const { repository } = this.state.guide;
        if (!repository) return;
        const news: Partial<GuideState> = { workflowError: null };
        try {
            const { installationId, name } = repository;
            news.workflows = await this.api.checkWorkflows(installationId, name);
            if (news.workflows.state === "ready") news.pullRequest = null;
        } catch (error) {
            news.workflowError = `The workflow files could not be read: ${String(error)}. Backyard tries again by itself.`;
        }
        // The answer may come after the user went on to another repository.
        if (this.isChosen(repository)) this.update(news);
    }

    /** Unless another start took its place, or the engine answered. */
    private updateStart(kind: EngineKind, news: Partial<EngineStart>): void {
        const { start } = this.state;
        if (start?.kind === kind) this.update({ start: { ...start, ...news } });
    }
}

const isSameRepository = (one: ChosenRepository | null, two: ChosenRepository | null) =>
    one?.installationId === two?.installationId && one?.name === two?.name;
