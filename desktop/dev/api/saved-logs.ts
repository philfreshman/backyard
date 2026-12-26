import type { SavedLogs, SavedLogsApi } from "../../src/api";

export function savedLogsApi(): SavedLogsApi {
    let saved: SavedLogs = {
        days: 14,
        choices: [1, 3, 7, 14, 30, 90],
        maxBytes: 500_000_000,
        size: { logs: 12, bytes: 3_400_000 },
    };
    return {
        savedLogs: async () => saved,
        setLogDays: async (days) => {
            saved = { ...saved, days };
        },
        deleteSavedLogs: async () => {
            saved = { ...saved, size: { logs: 0, bytes: 0 } };
        },
    };
}
