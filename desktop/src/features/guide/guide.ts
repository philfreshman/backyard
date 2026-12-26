import type {
    ChosenRepository,
    ClaudeApi,
    ConnectionStatus,
    DeviceApi,
    EngineApi,
    EngineKind,
    EngineOption,
    EngineStatus,
    GithubPagesApi,
    GuideApi,
    GuideSnapshot,
    GuideView,
    LinkedInstallation,
    PullRequestApi,
    RepositoryCheck,
    RepositoryPage,
    WorkflowApi,
} from "../../api";
import { actionButton, paragraph } from "../../shared/controls";
import { element } from "../../shared/dom";
import type { Page } from "../../shared/page";
import { Poller } from "../../shared/polling";
import { type EngineStart, engineStep } from "./guide-engine";
import { ImageProgress } from "./guide-image";
import { githubStep, repositoryStep } from "./guide-repository";
import { runStep, type RunStepState, runText } from "./guide-run";
import {
    currentStep,
    engineAnswers,
    type GuideFacts,
    isStepDone,
    type Step,
    STEP_TITLES,
    STEPS,
} from "./guide-steps";
import { workflowStep } from "./guide-workflow";

export type SetupGuideApi = GuideApi &
    GithubPagesApi &
    Pick<EngineApi, "engineStatus" | "setEngine"> &
    Pick<DeviceApi, "startLink" | "refreshLinks"> &
    WorkflowApi &
    PullRequestApi &
    ClaudeApi;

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

export interface GuideStart {
    guide: GuideSnapshot;
    links: LinkedInstallation[];
    status: ConnectionStatus;
    /** The user wants to see the dashboard instead. */
    onLeave(): void;
    /** The guide learned of repositories that the dashboard should show too. */
    onLinks(links: LinkedInstallation[]): void;
    /** `isUnfinished` may have changed. */
    onProgress(): void;
}

/** What a step shows. It is only built again when `key` changes, so that ticks and focus stay. */
interface StepBody {
    key: unknown;
    build(): HTMLElement[];
    /** A problem that may pass by itself. It is shown above, without building the rest again. */
    problem?: string | null;
}

/** The page that leads a new user to their first job on this machine. */
export class SetupGuide implements Page {
    private engine: EngineStatus | null = null;
    private engineError: string | null = null;
    private options: EngineOption[] = [];
    private start: EngineStart | null = null;
    private links: LinkedInstallation[];
    private linksError: string | null = null;
    private status: ConnectionStatus;
    private guide: GuideSnapshot;
    private github = { isWaiting: false, error: null as string | null };
    private isChoosingRepository = false;
    private workflows: RepositoryCheck | null = null;
    private workflowError: string | null = null;
    /** The pull request with the changed workflow, until the change is on the default branch. */
    private pullRequest: number | null = null;
    /** The engine that was last asked for the image. Another one has its own images. */
    private imageSocket: string | null = null;

    private isPageShown = false;
    private isWindowShown = true;

    private readonly engineSearch = new Poller(() => this.askEngine(), ENGINE_SEARCH);
    private readonly engineWatch = new Poller(() => this.askEngine(), ENGINE_WATCH);
    private readonly imageFetch = new Poller(() => this.fetchImage(), IMAGE_RETRY);
    private readonly linksRefresh = new Poller(() => this.refreshLinks(), LINKS_REFRESH);
    private workflowCheck = new Poller(() => this.checkWorkflows(), WORKFLOW_CHECK);

    private readonly items = STEPS.map((step, index) => new StepItem(step, index + 1));
    private readonly image = new ImageProgress();
    private readonly error = element("p", "error");
    private readonly announcer = element("p", "visually-hidden");
    private readonly laterButton = actionButton("", () => this.run(this.finishLater()));
    private readonly end = element("section", "guide-end");
    private readonly mergeReminder = paragraph("");
    private announced = "";

    constructor(
        private readonly page: HTMLElement,
        private readonly api: SetupGuideApi,
        private readonly startState: GuideStart,
    ) {
        this.guide = startState.guide;
        this.links = startState.links;
        this.status = startState.status;
        this.buildPage();
        this.draw();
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

    get view(): GuideView {
        return this.guide.view;
    }

    /** The user set the guide aside, and there is still something to do. */
    get isUnfinished(): boolean {
        return this.view === "setAside" && !this.guide.firstJobRan;
    }

    /** Goes on with a guide that was set aside, so that it also opens after a restart. */
    private async resume(): Promise<void> {
        if (this.view === "setAside") this.take(await this.api.showGuide("open"));
    }

    /** The user doesn't want to be reminded any more. */
    async dismiss(): Promise<void> {
        this.take(await this.api.showGuide("closed"));
    }

    /** The page was opened, or another one covers it. */
    setShown(isShown: boolean): void {
        this.isPageShown = isShown;
        this.updatePolling();
        if (isShown) this.resume().catch(() => {});
    }

    showLinks(links: LinkedInstallation[]): void {
        this.links = links;
        this.linksError = null;
        this.github = { isWaiting: false, error: null };
        this.draw();
    }

    showLinkError(error: string): void {
        this.github = { isWaiting: false, error };
        this.draw();
    }

    showStatus(status: ConnectionStatus): void {
        this.status = status;
        this.draw();
    }

    private get facts(): GuideFacts {
        const { engine, links, guide, workflows, isChoosingRepository } = this;
        return { engine, links, guide, workflows, isChoosingRepository };
    }

    private get repositories(): ChosenRepository[] {
        return this.links.flatMap(({ installationId, repositories }) =>
            repositories.map((name) => ({ installationId, name })),
        );
    }

    /** Takes over a snapshot, unless a newer one has overtaken it. */
    private take(guide: GuideSnapshot): void {
        if (guide.revision < this.guide.revision) return;
        const { guide: before } = this;
        this.guide = guide;
        if (!isSameRepository(before.repository, guide.repository)) this.forgetWorkflows();
        // The likely reason is an engine that was stopped.
        if (guide.image.name === "failed" && before.image.name !== "failed") {
            this.engineWatch.startOver();
        }
        this.draw();
        this.startState.onProgress();
    }

    private forgetWorkflows(): void {
        this.workflows = null;
        this.workflowError = null;
        this.pullRequest = null;
        this.workflowCheck.setActive(false);
        this.workflowCheck = new Poller(() => this.checkWorkflows(), WORKFLOW_CHECK);
    }

    private updatePolling(): void {
        const { facts, guide } = this;
        const isVisible = this.isPageShown && this.isWindowShown && !document.hidden;
        const isWanted = isVisible && !guide.firstJobRan;
        const step = currentStep(facts);
        const hasEngine = engineAnswers(facts);
        this.engineSearch.setActive(isWanted && !hasEngine);
        this.engineWatch.setActive(isWanted && hasEngine);
        this.imageFetch.setActive(isWanted && hasEngine && !this.hasImage());
        this.linksRefresh.setActive(
            isWanted && step === "repository" && this.repositories.length === 0,
        );
        this.workflowCheck.setActive(isWanted && step === "workflow");
    }

    private hasImage(): boolean {
        return this.guide.image.name === "ready" && this.imageSocket === this.engine?.socket;
    }

    private async askEngine(): Promise<void> {
        try {
            const [engine, options] = await Promise.all([
                this.engineStatus(),
                this.api.engineOptions(),
            ]);
            this.engine = engine;
            this.options = options;
            this.engineError = null;
        } catch (error) {
            this.engineError = `Backyard can't look for an engine: ${String(error)}`;
        }
        if (engineAnswers(this.facts)) this.start = null;
        this.draw();
    }

    /**
     * Asks a second time before it gives up an engine that answered until now. One that unpacks an
     * image can be too busy for once, and going back a step would lose what the user ticked.
     */
    private async engineStatus(): Promise<EngineStatus> {
        const engine = await this.api.engineStatus();
        const isLost = engineAnswers(this.facts) && !engineAnswers({ engine });
        return isLost ? this.api.engineStatus() : engine;
    }

    private async fetchImage(): Promise<void> {
        const socket = this.engine?.socket ?? null;
        await this.api.fetchDefaultImage();
        this.imageSocket = socket;
        this.updatePolling();
    }

    private async refreshLinks(): Promise<void> {
        try {
            this.links = await this.api.refreshLinks();
            this.linksError = null;
            this.startState.onLinks(this.links);
        } catch (error) {
            this.linksError = `The repositories could not be read: ${String(error)}`;
        }
        this.draw();
    }

    private async checkWorkflows(): Promise<void> {
        const { repository } = this.guide;
        if (!repository) return;
        const isCurrent = () => isSameRepository(repository, this.guide.repository);
        try {
            const { installationId, name } = repository;
            const workflows = await this.api.checkWorkflows(installationId, name);
            if (!isCurrent()) return;
            this.workflows = workflows;
            if (workflows.state === "ready") this.pullRequest = null;
            this.workflowError = null;
        } catch (error) {
            if (!isCurrent()) return;
            this.workflowError = `The workflow files could not be read: ${String(error)}. Backyard tries again by itself.`;
        }
        this.draw();
    }

    private waitForMerge(repository: ChosenRepository, pullRequest: number): void {
        // The answer may come after the user went on to another repository.
        if (!isSameRepository(repository, this.guide.repository)) return;
        this.pullRequest = pullRequest;
        this.workflowCheck.startOver();
        this.draw();
    }

    private async startEngine({ kind, label }: EngineOption): Promise<void> {
        if (this.start?.kind === kind && this.start.error === null && !this.start.isSlow) return;
        this.start = { kind, label, error: null, isSlow: false };
        this.draw();
        const slowTimer = setTimeout(() => this.updateStart(kind, { isSlow: true }), SLOW_START);
        try {
            await this.api.startEngine(kind);
            this.engineSearch.startOver();
        } catch (error) {
            clearTimeout(slowTimer);
            this.updateStart(kind, { error: String(error) });
        }
    }

    /** Unless another start took its place, or the engine answered. */
    private updateStart(kind: EngineKind, news: Partial<EngineStart>): void {
        if (this.start?.kind !== kind) return;
        this.start = { ...this.start, ...news };
        this.draw();
    }

    private async useAnyEngine(): Promise<void> {
        this.engine = await this.api.setEngine({ mode: "auto" });
        this.draw();
    }

    private async connectGithub(): Promise<void> {
        await this.api.startLink();
        this.github = { isWaiting: true, error: null };
        this.draw();
    }

    private async choose(repository: ChosenRepository): Promise<void> {
        const guide = await this.api.chooseGuideRepository(repository);
        this.isChoosingRepository = false;
        this.take(guide);
    }

    private chooseAnother(): void {
        this.isChoosingRepository = true;
        this.draw();
    }

    private async openPage(page: RepositoryPage): Promise<void> {
        const repository = this.guide.run?.repository ?? this.guide.repository?.name;
        if (repository) await this.api.openOnGithub(repository, page);
    }

    private async finishLater(): Promise<void> {
        // A guide that was closed for good is only being looked at.
        if (this.guide.view !== "closed") await this.leaveAs("setAside");
        else this.startState.onLeave();
    }

    private async leaveAs(view: GuideView): Promise<void> {
        this.take(await this.api.showGuide(view));
        this.startState.onLeave();
    }

    /** Runs what a button asks for and shows if it fails. */
    private readonly run = (action: Promise<void>): void => {
        this.error.hidden = true;
        action.catch((error: unknown) => {
            this.error.textContent = String(error);
            this.error.hidden = false;
        });
    };

    private buildPage(): void {
        const heading = element("h1", "", "Setup guide");
        // Where the focus lands when a button on another page opens the guide.
        heading.tabIndex = -1;
        const title = element("div", "");
        title.append(
            heading,
            paragraph(
                "Five steps to the first job on this machine. Backyard ticks them off by itself.",
                "hint",
            ),
        );
        const header = element("header", "");
        header.append(title, this.laterButton);
        const list = element("ol", "guide-steps");
        list.setAttribute("role", "list");
        list.append(...this.items.map((item) => item.node));
        this.error.setAttribute("role", "alert");
        this.error.hidden = true;
        this.announcer.setAttribute("role", "status");
        this.end.append(
            element("h2", "", "You're set up"),
            paragraph(
                "From now on, runs that you start come to this machine while Backyard is running. Everything else goes to GitHub. On the dashboard you can set up more workflows and repositories.",
            ),
            this.mergeReminder,
            actionButton("Go to the dashboard", () => this.run(this.leaveAs("closed")), "primary"),
        );
        this.page.replaceChildren(
            header,
            this.error,
            list,
            this.image.node,
            this.end,
            this.announcer,
        );
    }

    private draw(): void {
        const step = currentStep(this.facts);
        const lostFocus = this.items
            .map((item) => item.update(this.lookOf(item.step, step)))
            .includes(true);
        const isOnOldStep = this.items.some(
            (item) => item.step !== step && item.title === document.activeElement,
        );
        const isButtonGone = step === null && document.activeElement === this.laterButton;
        if (lostFocus || isButtonGone || (isOnOldStep && step !== null)) this.focusStep(step);
        this.image.show(this.guide.image);
        this.image.node.hidden = step === null;
        this.end.hidden = step !== null;
        this.mergeReminder.textContent = this.mergeText;
        this.mergeReminder.hidden = this.mergeText === "";
        this.laterButton.hidden = step === null;
        this.laterButton.textContent =
            this.guide.view === "closed" ? "Close the guide" : "Finish later";
        this.announce(step);
        this.updatePolling();
    }

    /** The control that had the focus is gone, and the keyboard would start at the top again. */
    private focusStep(step: Step | null): void {
        const next = this.items.find((item) => item.step === step) ?? this.items.at(-1);
        next?.title.focus();
    }

    private lookOf(step: Step, current: Step | null): StepLook {
        const isDone = isStepDone(step, this.facts);
        const isOpen = step === current || (step === "firstRun" && isDone);
        return {
            state: isDone ? "done" : step === current ? "current" : "waiting",
            summary: isDone ? this.summaryOf(step) : isOpen ? this.hintOf(step) : "",
            body: isOpen ? this.bodyOf(step) : null,
        };
    }

    private summaryOf(step: Step): string {
        const { engine, guide } = this;
        if (step === "engine" && engine?.health.state === "healthy") {
            return `${engine.health.product} ${engine.health.version} answers.`;
        }
        if (step === "repository" && guide.repository) return guide.repository.name;
        return "";
    }

    /** A refused run doesn't finish the workflow step, but the user may be waiting for it. */
    private hintOf(step: Step): string {
        if (step !== "workflow") return "";
        const run = this.guide.run ? runText(this.runState) : "";
        return [this.mergeText, run].filter((text) => text !== "").join(" ");
    }

    /** The app doesn't hear when it is merged or closed, so this doesn't say that it is open. */
    private get mergeText(): string {
        return this.pullRequest === null
            ? ""
            : `The change is in pull request #${this.pullRequest}. Merge it on GitHub if you haven't yet. Until then, only runs of the pull request itself can come here.`;
    }

    private get runState(): RunStepState {
        const { guide, status } = this;
        return { guide, status, isImageReady: guide.image.name === "ready" };
    }

    private bodyOf(step: Step): StepBody {
        switch (step) {
            case "engine": {
                const { engine, options, start } = this;
                const state = { engine, options, start };
                return {
                    key: state,
                    build: () =>
                        engineStep(state, {
                            startEngine: (option) => this.run(this.startEngine(option)),
                            openInstallPage: (kind) => this.run(this.api.openInstallPage(kind)),
                            useAnyEngine: () => this.run(this.useAnyEngine()),
                        }),
                    problem: this.engineError,
                };
            }
            case "github":
                return {
                    key: this.github,
                    build: () => githubStep(this.github, () => this.run(this.connectGithub())),
                };
            case "repository": {
                const state = { links: this.links, error: this.linksError };
                return {
                    key: state,
                    build: () =>
                        repositoryStep(state, {
                            choose: (repository) => this.run(this.choose(repository)),
                            connect: () => this.run(this.connectGithub()),
                        }),
                };
            }
            case "workflow":
                return this.workflowBody();
            case "firstRun": {
                const state = this.runState;
                const { run, worker, firstJobRan } = state.guide;
                return {
                    key: [run, worker, firstJobRan, state.status, state.isImageReady],
                    build: () => runStep(state, (page) => this.run(this.openPage(page))),
                };
            }
        }
    }

    private workflowBody(): StepBody {
        const { repository } = this.guide;
        if (!repository) return { key: null, build: () => [] };
        const state = {
            repository,
            check: this.workflows,
            hasFailed: this.workflows === null && this.workflowError !== null,
            canChooseAnother: this.repositories.length > 1,
        };
        const actions = {
            chooseAnother: () => this.chooseAnother(),
            createWorkflow: () => this.run(this.openPage({ name: "newWorkflow" })),
            onHandedOver: () => this.workflowCheck.startOver(),
            onPullRequest: (number: number) => this.waitForMerge(repository, number),
        };
        return {
            key: state,
            build: () => workflowStep(state, actions, this.api),
            problem: this.workflowError,
        };
    }

    /** Tells screen readers about what changed without them, once. */
    private announce(step: Step | null): void {
        const done = STEPS.filter((name) => isStepDone(name, this.facts)).map(
            (n) => STEP_TITLES[n],
        );
        const steps = done.length > 0 ? `${done.join(", ")}: done. ` : "";
        const news =
            step === "firstRun" || step === null
                ? runText(this.runState)
                : `Next: ${STEP_TITLES[step]}. ${this.newsOf(step)}`;
        const text = `${steps}${news}`;
        // Not what the page starts with: that is read anyway.
        if (this.announced !== "" && this.announced !== text) this.announcer.textContent = text;
        this.announced = text;
    }

    private newsOf(step: Step): string {
        if (step === "github") return this.github.error ?? "";
        if (step !== "engine" || !this.start) return "";
        const { label, error } = this.start;
        return error === null ? `${label} is starting.` : `${label} didn't start: ${error}`;
    }
}

const isSameRepository = (one: ChosenRepository | null, two: ChosenRepository | null) =>
    one?.installationId === two?.installationId && one?.name === two?.name;

interface StepLook {
    state: "done" | "current" | "waiting";
    /** What was found, for a step that is done, or what the user should know about the open one. */
    summary: string;
    body: StepBody | null;
}

const STATE_TEXTS: Record<StepLook["state"], string> = {
    done: "Done",
    current: "Now",
    waiting: "Later",
};

/** One step in the list: a number or tick, the title, and what to do while it is the current one. */
class StepItem {
    readonly node = element("li", "guide-step");
    readonly title = element("h2", "");
    private readonly mark = element("span", "guide-mark");
    private readonly state = element("span", "guide-state");
    private readonly summary = paragraph("", "hint");
    private readonly problem = paragraph("", "error");
    private readonly body = element("div", "guide-body");
    private bodyKey = "";

    constructor(
        readonly step: Step,
        private readonly number: number,
    ) {
        this.node.dataset.step = step;
        this.mark.setAttribute("aria-hidden", "true");
        this.title.textContent = STEP_TITLES[step];
        // Only for the focus to land on when a step is ticked off under the user's hands.
        this.title.tabIndex = -1;
        this.body.hidden = true;
        const head = element("div", "guide-head");
        head.append(this.mark, this.title, this.state);
        this.node.append(head, this.summary, this.problem, this.body);
    }

    /** Returns whether the control with the keyboard focus went away. */
    update({ state, summary, body }: StepLook): boolean {
        this.node.dataset.state = state;
        if (state === "current") this.node.setAttribute("aria-current", "step");
        else this.node.removeAttribute("aria-current");
        this.mark.textContent = state === "done" ? "✓" : String(this.number);
        this.state.textContent = STATE_TEXTS[state];
        this.summary.textContent = summary;
        this.summary.hidden = summary === "";
        this.problem.textContent = body?.problem ?? "";
        this.problem.hidden = !body?.problem;
        return this.updateBody(body);
    }

    private updateBody(body: StepBody | null): boolean {
        const key = body ? JSON.stringify(body.key) : "";
        if (key === this.bodyKey) return false;
        this.bodyKey = key;
        const focused = document.activeElement;
        const hadFocus = this.body.contains(focused);
        this.body.replaceChildren(...(body?.build() ?? []));
        this.body.hidden = body === null;
        if (!hadFocus) return false;
        const sameButton = [...this.body.querySelectorAll("button")].find(
            ({ textContent }) => textContent === focused?.textContent,
        );
        sameButton?.focus();
        return sameButton === undefined;
    }
}
