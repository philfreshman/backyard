export interface PollerOptions {
    /** The waits between two requests in ms; the last one repeats. */
    delays: readonly number[];
    /** The shortest time between the starts of two requests in ms, whatever happens. */
    minGap?: number;
}

/** Repeats a request while it is needed, one at a time. */
export class Poller {
    private isActive = false;
    private isRunning = false;
    /** The running request began before something changed, so its answer may be old. */
    private isOutdated = false;
    private requests = 0;
    private lastStart = Number.NEGATIVE_INFINITY;
    private timer: ReturnType<typeof setTimeout> | undefined;

    constructor(
        private readonly task: () => Promise<unknown>,
        private readonly options: PollerOptions,
    ) {}

    setActive(isActive: boolean): void {
        if (this.isActive === isActive) return;
        this.isActive = isActive;
        if (isActive) this.startOver();
        else clearTimeout(this.timer);
    }

    /** Asks again soon, and often at first: something may have changed. */
    startOver(): void {
        this.requests = 0;
        if (this.isRunning) {
            this.isOutdated = true;
            return;
        }
        const wait = this.gapLeft();
        if (wait === 0) void this.run();
        else this.runIn(wait);
    }

    private gapLeft(): number {
        return Math.max(0, this.lastStart + (this.options.minGap ?? 0) - Date.now());
    }

    private runIn(delay: number): void {
        clearTimeout(this.timer);
        this.timer = setTimeout(() => void this.run(), delay);
    }

    private async run(): Promise<void> {
        clearTimeout(this.timer);
        if (!this.isActive || this.isRunning) return;
        this.isRunning = true;
        this.isOutdated = false;
        this.lastStart = Date.now();
        try {
            await this.task();
        } catch {
            // The task shows its own failures; the next try may work.
        }
        this.isRunning = false;
        if (this.isActive) this.runIn(this.isOutdated ? this.gapLeft() : this.nextDelay());
    }

    private nextDelay(): number {
        const { delays } = this.options;
        const delay = delays[Math.min(this.requests, delays.length - 1)] ?? 0;
        this.requests += 1;
        return delay;
    }
}
