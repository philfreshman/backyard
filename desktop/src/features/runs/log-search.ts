import type { JobLogApi, LogPlace, StepHits } from "../../api";
import { actionButton } from "../../shared/controls";
import { element, setText } from "../../shared/dom";
import { searchPattern } from "./log-marks";

type SearchApi = Pick<JobLogApi, "searchLog" | "firstLogError">;

/** What the search needs of the page around it. */
interface SearchedPage {
    /** The position of the step that is open. */
    shownStep(): number | null;
    /** Points at a line, wherever it is. */
    goTo(place: LogPlace): Promise<void>;
    /** Marks what was found in every line that is there. */
    mark(pattern: RegExp | null): void;
    showError(failure: unknown): void;
}

/** So long the user has to stop typing. */
const TYPING_PAUSE_MS = 150;
/** The app takes up to 1000 bytes (desktop/core/src/log_archive/search.rs). */
const MAX_LENGTH = 200;
/** What `keyCode` is while a character is still being written, for WebKit. */
const COMPOSING_KEY = 229;

const FIELD_LABEL = "Search all steps of this job";

/** Searches the whole log of a job, and leads from hit to hit. A hit is a line. */
export class LogSearch {
    readonly element = element("form", "log-search");
    private readonly field = element("input", "");
    private readonly status = element("span", "hint");
    private readonly steps = element("span", "log-search-steps");
    private jobId = 0;
    private hits: StepHits[] = [];
    private current: LogPlace | undefined;
    /** Counts the requests, so that a slow answer can't be taken for a newer one. */
    private requests = 0;
    private timer: ReturnType<typeof setTimeout> | undefined;
    private isSearching = false;

    constructor(
        private readonly api: SearchApi,
        private readonly page: SearchedPage,
    ) {
        this.element.setAttribute("role", "search");
        this.field.type = "search";
        this.field.placeholder = FIELD_LABEL;
        this.field.setAttribute("aria-label", FIELD_LABEL);
        this.field.maxLength = MAX_LENGTH;
        this.field.autocomplete = "off";
        this.field.spellcheck = false;
        this.status.setAttribute("role", "status");
        this.steps.append(
            actionButton("Previous", () => void this.move(-1)),
            actionButton("Next", () => void this.move(1)),
        );
        this.element.append(
            this.field,
            this.status,
            this.steps,
            actionButton("First error", () => void this.showFirstError()),
        );
        this.field.addEventListener("input", () => this.onType());
        this.field.addEventListener("keydown", (event) => this.onKey(event));
        this.element.addEventListener("submit", (event) => {
            event.preventDefault();
            void this.move(1);
        });
        this.draw();
    }

    /** Begins with another log. */
    open(jobId: number): void {
        this.jobId = jobId;
        this.clear();
    }

    focus(): void {
        this.field.focus();
        this.field.select();
    }

    /** The log has more lines now. */
    async refresh(): Promise<void> {
        const isBusy = this.isSearching || this.timer !== undefined;
        if (this.field.value !== "" && !isBusy) await this.search();
    }

    private clear(): void {
        clearTimeout(this.timer);
        this.timer = undefined;
        this.requests += 1;
        this.isSearching = false;
        this.field.value = "";
        this.hits = [];
        this.current = undefined;
        this.page.mark(null);
        this.draw();
    }

    private onType(): void {
        clearTimeout(this.timer);
        // Those of the text before lead nowhere any more.
        this.hits = [];
        this.current = undefined;
        if (this.field.value === "") return this.clear();
        this.timer = setTimeout(() => void this.searchAnew(), TYPING_PAUSE_MS);
    }

    /** Enter alone is up to the browser, which submits the form. */
    private onKey(event: KeyboardEvent): void {
        if (event.isComposing || event.keyCode === COMPOSING_KEY) return;
        if (event.key === "Escape" && this.field.value !== "") {
            event.preventDefault();
            this.clear();
        } else if (event.key === "Enter" && event.shiftKey) {
            event.preventDefault();
            void this.move(-1);
        }
    }

    private async searchAnew(): Promise<void> {
        clearTimeout(this.timer);
        this.timer = undefined;
        this.page.mark(searchPattern(this.field.value));
        if (await this.search()) await this.goTo(this.firstInShownStep());
    }

    /** Returns whether its answer is the one to go on with. */
    private async search(): Promise<boolean> {
        this.requests += 1;
        const request = this.requests;
        this.isSearching = true;
        try {
            const hits = await this.api.searchLog(this.jobId, this.field.value);
            if (request !== this.requests) return false;
            this.hits = hits;
            this.draw();
            return true;
        } catch (failure) {
            if (request === this.requests) this.fail(failure);
            return false;
        } finally {
            if (request === this.requests) this.isSearching = false;
        }
    }

    /** Nobody knows whether there are hits, so it says nothing about them. */
    private fail(failure: unknown): void {
        this.hits = [];
        this.steps.hidden = true;
        setText(this.status, "");
        this.page.showError(failure);
    }

    private async move(by: 1 | -1): Promise<void> {
        if (this.field.value === "") return;
        // The user didn't wait for the search.
        if (this.timer !== undefined) return this.searchAnew();
        const { total } = this;
        if (total === 0) return;
        if (!this.current) return this.goTo(this.firstInShownStep());
        await this.goTo(this.place((this.indexOf(this.current) + by + total) % total));
    }

    private async goTo(place: LogPlace | undefined): Promise<void> {
        this.current = place;
        this.draw();
        if (place) await this.attempt(() => this.page.goTo(place));
    }

    private async showFirstError(): Promise<void> {
        await this.attempt(async () => {
            const jobId = this.jobId;
            const place = await this.api.firstLogError(jobId);
            if (jobId !== this.jobId) return;
            if (place) await this.page.goTo(place);
            else setText(this.status, "This log marks no error.");
        });
    }

    /** Does something with the log and says if it fails, unless another log is open by then. */
    private async attempt(action: () => Promise<void>): Promise<void> {
        const { jobId } = this;
        try {
            await action();
        } catch (failure) {
            if (jobId === this.jobId) this.page.showError(failure);
        }
    }

    private get total(): number {
        return this.hits.reduce((total, { lines }) => total + lines.length, 0);
    }

    private place(index: number): LogPlace | undefined {
        let rest = index;
        for (const { step, lines } of this.hits) {
            const line = lines[rest];
            if (line !== undefined) return { step, line };
            rest -= lines.length;
        }
        return undefined;
    }

    /** How many hits there are before this place. */
    private indexOf({ step, line }: LogPlace): number {
        return this.hits.reduce((before, hits) => {
            if (hits.step > step) return before;
            if (hits.step < step) return before + hits.lines.length;
            const next = hits.lines.findIndex((number) => number >= line);
            return before + (next === -1 ? hits.lines.length : next);
        }, 0);
    }

    /** The first hit in the step that is open or after it, or else the first of all. */
    private firstInShownStep(): LogPlace | undefined {
        const step = this.page.shownStep() ?? 0;
        return this.place(this.indexOf({ step, line: 0 })) ?? this.place(0);
    }

    private draw(): void {
        this.steps.hidden = this.total === 0;
        setText(this.status, this.countText());
    }

    private countText(): string {
        if (this.field.value === "" || this.timer !== undefined) return "";
        const { total } = this;
        if (total === 0) return "Nothing found";
        const lines = total === 1 ? "1 line" : `${total} lines`;
        return this.current ? `${this.indexOf(this.current) + 1} of ${lines}` : lines;
    }
}
