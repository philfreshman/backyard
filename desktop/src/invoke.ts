import { invoke as callShell } from "@tauri-apps/api/core";

/** Calls a command of the app shell. An error also goes to the app's log, because the window only
 * shows it for a moment. */
export async function invoke<T>(command: string, args?: Record<string, unknown>): Promise<T> {
    try {
        return await callShell<T>(command, args);
    } catch (error) {
        callShell("log_failure", { command, error: String(error) }).catch(() => {});
        throw error;
    }
}
