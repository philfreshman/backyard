import { vi } from "vitest";
import type { SavedLogs, SavedLogsApi } from "../../src/api";

/** The part of the app shell that keeps logs in files. */
export class FakeSavedLogs {
    saved: SavedLogs = {
        days: 14,
        choices: [1, 3, 7, 14, 30, 90],
        maxBytes: 500_000_000,
        size: { logs: 12, bytes: 3_400_000 },
    };

    readonly api = {
        savedLogs: vi.fn<SavedLogsApi["savedLogs"]>(async () => structuredClone(this.saved)),
        setLogDays: vi.fn<SavedLogsApi["setLogDays"]>(async (days) => {
            this.saved.days = days;
            this.saved.size = { logs: 1, bytes: 900 };
        }),
        deleteSavedLogs: vi.fn<SavedLogsApi["deleteSavedLogs"]>(async () => {
            this.saved.size = { logs: 0, bytes: 0 };
        }),
    };
}
