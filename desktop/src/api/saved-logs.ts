import { invoke } from "./invoke";

export interface SavedLogs {
    /** For how many days logs stay. */
    days: number;
    choices: number[];
    /** What all of them together may take. */
    maxBytes: number;
    size: { logs: number; bytes: number };
}

/** The logs that the app keeps in files. */
export interface SavedLogsApi {
    savedLogs(): Promise<SavedLogs>;
    /** Also deletes the logs that are older than that. */
    setLogDays(days: number): Promise<void>;
    deleteSavedLogs(): Promise<void>;
}

export const savedLogsApi: SavedLogsApi = {
    savedLogs: () => invoke("saved_logs"),
    setLogDays: (days) => invoke("set_log_days", { days }),
    deleteSavedLogs: () => invoke("delete_saved_logs"),
};
