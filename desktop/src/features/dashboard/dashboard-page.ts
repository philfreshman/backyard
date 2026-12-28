import type {
    ClaudeApi,
    DashboardState,
    DeviceApi,
    GithubPagesApi,
    LinkedInstallation,
    PullRequestApi,
    SuggestedImage,
    UpdateView,
    WorkflowApi,
} from "../../api";
import { fromMarkup, required } from "../../shared/dom";
import { ErrorLine } from "../../shared/error-line";
import type { Page } from "../../shared/page";
import { UpdateBanner } from "../updates/updates";
import { type CannotAsk, WorkflowChecks } from "../workflows/workflows";
import { ImageOffers } from "./image-offer";
import { type ImageControls, ImageSuggestions, linkList } from "./link-list";

type DashboardApi = Pick<
    DeviceApi,
    "startLink" | "unlink" | "setRepositoryImage" | "dismissImageSuggestion"
> &
    WorkflowApi &
    GithubPagesApi &
    PullRequestApi &
    ClaudeApi;

/** What the page leads to, or finds out for other pages. */
interface DashboardEvents {
    /** An installation was unlinked, and these are left. */
    onLinks(links: LinkedInstallation[]): void;
    /** What the checks say about workflows that can't ask Backyard may have changed. */
    onChecks(cannotAsk: CannotAsk[]): void;
    onContinueGuide(): void;
    onDismissGuide(): Promise<void>;
    onShowUpdate(): void;
}

/** The page with the linked repositories, and with what needs attention. */
export class DashboardPage implements Page {
    private readonly error = new ErrorLine();
    private readonly updateBanner: UpdateBanner;
    private readonly guideBanner: HTMLElement;
    private readonly list: HTMLElement;
    private readonly workflows: WorkflowChecks;
    private readonly images: ImageControls;
    private readonly suggestions: ImageSuggestions;
    private readonly offers: ImageOffers;
    private links: LinkedInstallation[];
    private repositoryImages: Record<string, string>;
    /** The repositories whose offer the user dismissed, in lower case. */
    private dismissedImages: string[];
    /** Drawing the list checks its workflows, so it waits until someone wants to know. */
    private isListDrawn = false;

    constructor(
        page: HTMLElement,
        private readonly api: DashboardApi,
        initial: DashboardState,
        private readonly events: DashboardEvents,
    ) {
        this.links = initial.links;
        this.repositoryImages = initial.repositoryImages;
        this.dismissedImages = initial.dismissedImages;
        this.images = {
            current: (repository) => this.repositoryImages[repository] ?? "",
            placeholder: initial.defaultImage,
            save: (repository, image) => this.saveImage(repository, image),
        };
        this.offers = new ImageOffers({
            offered: (installationId, repository) => this.imageToOffer(installationId, repository),
            save: (repository, image) => this.saveImage(repository, image),
            dismiss: (repository) => this.dismissImage(repository),
        });
        this.workflows = new WorkflowChecks(api, () => {
            events.onChecks(this.workflows.cannotAsk());
            this.offers.refresh();
        });
        this.updateBanner = new UpdateBanner(() => events.onShowUpdate());
        this.error.element.dataset.error = "";

        this.suggestions = new ImageSuggestions(initial.suggestedImages);
        page.replaceChildren(layout(), this.suggestions.element);
        required(page, "header").after(this.error.element, this.updateBanner.element);
        this.list = required(page, "[data-links]");
        this.guideBanner = required(page, "[data-guide-banner]");
        this.connectButtons(page);
    }

    get repositories(): string[] {
        return this.links.flatMap(({ repositories }) => repositories);
    }

    /** The fields of the repositories stay as they are, with what the user typed. */
    suggestImages(images: string[]): void {
        this.suggestions.show(images);
    }

    setShown(isShown: boolean): void {
        if (isShown) this.startChecks();
    }

    /** Draws the list for the first time, which checks its workflows. */
    startChecks(): void {
        if (this.isListDrawn) return;
        this.isListDrawn = true;
        this.drawLinks();
    }

    /** Shows links that the user or the worker changed. */
    showLinks(links: LinkedInstallation[]): void {
        this.error.clear();
        this.takeLinks(links);
    }

    /** Takes over links, and leaves an error in sight that isn't about them. */
    takeLinks(links: LinkedInstallation[]): void {
        this.links = links;
        if (this.isListDrawn) this.drawLinks();
    }

    showError(failure: unknown): void {
        this.error.show(failure);
    }

    showUpdate(view: UpdateView): void {
        this.updateBanner.show(view);
    }

    /** Offers to go on with a guide that was set aside. */
    offerGuide(isUnfinished: boolean): void {
        this.guideBanner.hidden = !isUnfinished;
    }

    private connectButtons(page: HTMLElement): void {
        const onClick = (selector: string, action: () => void) =>
            required(page, selector).addEventListener("click", action);
        const showError = (failure: unknown) => this.showError(failure);
        onClick("[data-link-repository]", () => this.api.startLink().catch(showError));
        onClick("[data-continue-guide]", () => this.events.onContinueGuide());
        onClick("[data-dismiss-guide]", () => this.events.onDismissGuide().catch(showError));
    }

    private drawLinks(): void {
        this.workflows.keepOnly(this.links);
        const unlink = (installationId: number) => void this.unlink(installationId);
        this.offers.clear();
        this.list.replaceChildren(
            ...linkList(this.links, unlink, this.images, this.workflows, this.offers),
        );
    }

    private async unlink(installationId: number): Promise<void> {
        try {
            this.events.onLinks(await this.api.unlink(installationId));
        } catch (failure) {
            this.showError(failure);
        }
    }

    private async saveImage(repository: string, image: string | null): Promise<string | undefined> {
        try {
            this.repositoryImages = await this.api.setRepositoryImage(repository, image);
            this.error.clear();
            this.offers.refresh();
            return this.repositoryImages[repository] ?? "";
        } catch (failure) {
            this.showError(failure);
            return undefined;
        }
    }

    /** Decided anew each time, as the user may have chosen an image while a check was running. */
    private imageToOffer(installationId: number, repository: string): SuggestedImage | null {
        const hasImage = Boolean(this.repositoryImages[repository]);
        const isDismissed = this.dismissedImages.includes(repository.toLowerCase());
        if (hasImage || isDismissed) return null;
        return this.workflows.suggestedImage(installationId, repository);
    }

    private async dismissImage(repository: string): Promise<boolean> {
        try {
            this.dismissedImages = await this.api.dismissImageSuggestion(repository);
            this.error.clear();
            this.offers.refresh();
            return true;
        } catch (failure) {
            this.showError(failure);
            return false;
        }
    }
}

const layout = () =>
    fromMarkup(`
    <header>
      <div>
        <h1 tabindex="-1">Dashboard</h1>
        <p class="hint">Runs you trigger execute here. Everything else falls back to GitHub.</p>
      </div>
      <button class="primary" type="button" data-link-repository>Link repository</button>
    </header>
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
    </section>`);
