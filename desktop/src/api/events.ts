import { listen } from "@tauri-apps/api/event";

/** Listens to an event of the app shell. */
export async function on<T>(event: string, listener: (payload: T) => void): Promise<void> {
    await listen<T>(event, ({ payload }) => listener(payload));
}
