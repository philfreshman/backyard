import { vi } from "vitest";
import type { UpdateApi, UpdateView } from "../../src/api";

export const upToDate: UpdateView = {
    currentVersion: "0.1.0",
    automatic: true,
    byHand: false,
    updated: false,
    phase: { state: "upToDate" },
    offer: null,
    problem: null,
};

export const offer = { version: "0.2.0", notes: "- Faster starts" };

/** The part of the app shell that updates the app. */
export class FakeUpdates {
    view: UpdateView = upToDate;
    private listener?: (view: UpdateView) => void;

    /** What the app shell reports when something about an update changes. */
    report(change: Partial<UpdateView>): void {
        this.view = { ...this.view, ...change };
        this.listener?.(this.view);
    }

    readonly api = {
        updateState: vi.fn<UpdateApi["updateState"]>(async () => this.view),
        onUpdate: vi.fn<UpdateApi["onUpdate"]>(async (listener) => {
            this.listener = listener;
        }),
        checkForUpdates: vi.fn<UpdateApi["checkForUpdates"]>(async () => {}),
        installUpdate: vi.fn<UpdateApi["installUpdate"]>(async () => {}),
        keepTakingRuns: vi.fn<UpdateApi["keepTakingRuns"]>(async () => {}),
        setAutomaticUpdates: vi.fn<UpdateApi["setAutomaticUpdates"]>(async () => {}),
        openReleasesPage: vi.fn<UpdateApi["openReleasesPage"]>(async () => {}),
    };
}
