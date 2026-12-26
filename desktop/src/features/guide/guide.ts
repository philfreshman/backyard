import type {
    ClaudeApi,
    ConnectionStatus,
    GithubPagesApi,
    GuideView,
    LinkedInstallation,
    PullRequestApi,
    RepositoryPage,
    WorkflowApi,
} from "../../api";
import { actionButton, paragraph } from "../../shared/controls";
import { element } from "../../shared/dom";
import { ErrorLine } from "../../shared/error-line";
import type { Page } from "../../shared/page";
import { engineStep } from "./guide-engine";
import { ImageProgress } from "./guide-image";
import {
    GuideProgress,
    type GuideProgressApi,
    type GuideProgressEvents,
    type GuideStart,
} from "./guide-progress";
import { githubStep, repositoryStep } from "./guide-repository";
import { runStep, type RunStepState, runText } from "./guide-run";
import { type StepBody, StepItem, type StepLook } from "./guide-step-item";
import { currentStep, isStepDone, type Step, STEP_TITLES, STEPS } from "./guide-steps";
import { workflowStep } from "./guide-workflow";

export type SetupGuideApi = GuideProgressApi &
    GithubPagesApi &
    WorkflowApi &
    PullRequestApi &
    ClaudeApi;

export interface GuideEvents extends Pick<GuideProgressEvents, "onLinks" | "onProgress"> {
    /** The user wants to see the dashboard instead. */
    onLeave(): void;
}

/**
 * The page that leads a new user to their first job on this machine. It draws what `GuideProgress`
 * knows, and passes on what the user asks for.
 */
export class SetupGuide implements Page {
    private readonly progress: GuideProgress;
    private readonly items = STEPS.map((step, index) => new StepItem(step, index + 1));
    private readonly image = new ImageProgress();
    private readonly error = new ErrorLine();
    private readonly announcer = element("p", "visually-hidden");
    private readonly laterButton = actionButton("", () => this.run(this.finishLater()));
    private readonly end = element("section", "guide-end");
    private readonly mergeReminder = paragraph("");
    private announced = "";

    constructor(
        private readonly page: HTMLElement,
        private readonly api: SetupGuideApi,
        start: GuideStart,
        private readonly events: GuideEvents,
    ) {
        this.progress = new GuideProgress(api, start, {
            onChange: () => this.draw(),
            onLinks: (links) => events.onLinks(links),
            onProgress: () => events.onProgress(),
        });
        this.buildPage();
        this.draw();
    }

    listen(): Promise<void> {
        return this.progress.listen();
    }

    get view(): GuideView {
        return this.state.guide.view;
    }

    /** The user set the guide aside, and there is still something to do. */
    get isUnfinished(): boolean {
        return this.view === "setAside" && !this.state.guide.firstJobRan;
    }

    setShown(isShown: boolean): void {
        this.progress.setShown(isShown);
        // Goes on with a guide that was set aside, so that it also opens after a restart.
        if (isShown && this.view === "setAside") this.progress.changeView("open").catch(() => {});
    }

    /** The user doesn't want to be reminded any more. */
    dismiss(): Promise<void> {
        return this.progress.changeView("closed");
    }

    showLinks(links: LinkedInstallation[]): void {
        this.progress.showLinks(links);
    }

    showLinkError(error: string): void {
        this.progress.showLinkError(error);
    }

    showStatus(status: ConnectionStatus): void {
        this.progress.showStatus(status);
    }

    private get state() {
        return this.progress.state;
    }

    private async openPage(page: RepositoryPage): Promise<void> {
        const { run, repository: chosen } = this.state.guide;
        const repository = run?.repository ?? chosen?.name;
        if (repository) await this.api.openOnGithub(repository, page);
    }

    private async finishLater(): Promise<void> {
        // A guide that was closed for good is only being looked at.
        if (this.view !== "closed") await this.leaveAs("setAside");
        else this.events.onLeave();
    }

    private async leaveAs(view: GuideView): Promise<void> {
        await this.progress.changeView(view);
        this.events.onLeave();
    }

    /** Runs what a button asks for and shows if it fails. */
    private readonly run = (action: Promise<void>): void => {
        this.error.clear();
        action.catch((failure: unknown) => this.error.show(failure));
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
            this.error.element,
            list,
            this.image.node,
            this.end,
            this.announcer,
        );
    }

    private draw(): void {
        const step = currentStep(this.state);
        const lostFocus = this.items
            .map((item) => item.update(this.lookOf(item.step, step)))
            .includes(true);
        const isOnOldStep = this.items.some(
            (item) => item.step !== step && item.title === document.activeElement,
        );
        const isButtonGone = step === null && document.activeElement === this.laterButton;
        if (lostFocus || isButtonGone || (isOnOldStep && step !== null)) this.focusStep(step);
        this.image.show(this.state.guide.image);
        this.image.node.hidden = step === null;
        this.end.hidden = step !== null;
        this.mergeReminder.textContent = this.mergeText;
        this.mergeReminder.hidden = this.mergeText === "";
        this.laterButton.hidden = step === null;
        this.laterButton.textContent = this.view === "closed" ? "Close the guide" : "Finish later";
        this.announce(step);
    }

    /** The control that had the focus is gone, and the keyboard would start at the top again. */
    private focusStep(step: Step | null): void {
        const next = this.items.find((item) => item.step === step) ?? this.items.at(-1);
        next?.title.focus();
    }

    private lookOf(step: Step, current: Step | null): StepLook {
        const isDone = isStepDone(step, this.state);
        const isOpen = step === current || (step === "firstRun" && isDone);
        return {
            state: isDone ? "done" : step === current ? "current" : "waiting",
            summary: isDone ? this.summaryOf(step) : isOpen ? this.hintOf(step) : "",
            body: isOpen ? this.bodyOf(step) : null,
        };
    }

    private summaryOf(step: Step): string {
        const { engine, guide } = this.state;
        if (step === "engine" && engine?.health.state === "healthy") {
            return `${engine.health.product} ${engine.health.version} answers.`;
        }
        if (step === "repository" && guide.repository) return guide.repository.name;
        return "";
    }

    /** A refused run doesn't finish the workflow step, but the user may be waiting for it. */
    private hintOf(step: Step): string {
        if (step !== "workflow") return "";
        const run = this.state.guide.run ? runText(this.runState) : "";
        return [this.mergeText, run].filter((text) => text !== "").join(" ");
    }

    /** The app doesn't hear when it is merged or closed, so this doesn't say that it is open. */
    private get mergeText(): string {
        const { pullRequest } = this.state;
        return pullRequest === null
            ? ""
            : `The change is in pull request #${pullRequest}. Merge it on GitHub if you haven't yet. Until then, only runs of the pull request itself can come here.`;
    }

    private get runState(): RunStepState {
        const { guide, status } = this.state;
        return { guide, status, isImageReady: guide.image.name === "ready" };
    }

    private bodyOf(step: Step): StepBody {
        const connect = () => this.run(this.progress.connectGithub());
        switch (step) {
            case "engine": {
                const { engine, options, start } = this.state;
                const state = { engine, options, start };
                return {
                    key: state,
                    build: () =>
                        engineStep(state, {
                            startEngine: (option) => this.run(this.progress.startEngine(option)),
                            openInstallPage: (kind) => this.run(this.api.openInstallPage(kind)),
                            useAnyEngine: () => this.run(this.progress.useAnyEngine()),
                        }),
                    problem: this.state.engineError,
                };
            }
            case "github": {
                const { github } = this.state;
                return { key: github, build: () => githubStep(github, connect) };
            }
            case "repository": {
                const state = { links: this.state.links, error: this.state.linksError };
                return {
                    key: state,
                    build: () =>
                        repositoryStep(state, {
                            choose: (repository) => this.run(this.progress.choose(repository)),
                            connect,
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
        const { progress } = this;
        const { guide, workflows, workflowError } = this.state;
        const { repository } = guide;
        if (!repository) return { key: null, build: () => [] };
        const state = {
            repository,
            check: workflows,
            hasFailed: workflows === null && workflowError !== null,
            canChooseAnother: progress.repositories.length > 1,
        };
        const actions = {
            chooseAnother: () => progress.chooseAnother(),
            createWorkflow: () => this.run(this.openPage({ name: "newWorkflow" })),
            onHandedOver: () => progress.checkWorkflowsSoon(),
            onPullRequest: (number: number) => progress.waitForMerge(repository, number),
        };
        return {
            key: state,
            build: () => workflowStep(state, actions, this.api),
            problem: workflowError,
        };
    }

    /** Tells screen readers about what changed without them, once. */
    private announce(step: Step | null): void {
        const done = STEPS.filter((name) => isStepDone(name, this.state)).map(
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
        const { github, start } = this.state;
        if (step === "github") return github.error ?? "";
        if (step !== "engine" || !start) return "";
        const { label, error } = start;
        return error === null ? `${label} is starting.` : `${label} didn't start: ${error}`;
    }
}
