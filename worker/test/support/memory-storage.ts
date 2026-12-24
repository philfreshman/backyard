import type { KeyValueStorage } from "../../src/links/store";

/** In-memory stand-in for Durable Object storage, including its single alarm. */
export class MemoryStorage implements KeyValueStorage {
    readonly entries = new Map<string, unknown>();
    private alarm: number | null = null;

    async get<T>(key: string): Promise<T | undefined> {
        return this.entries.get(key) as T | undefined;
    }

    async put<T>(key: string, value: T): Promise<void> {
        this.entries.set(key, structuredClone(value));
    }

    async delete(key: string): Promise<boolean> {
        return this.entries.delete(key);
    }

    async list<T>({ prefix }: { prefix: string }): Promise<Map<string, T>> {
        const matching = [...this.entries].filter(([key]) => key.startsWith(prefix));
        return new Map(matching.sort(([a], [b]) => a.localeCompare(b))) as Map<string, T>;
    }

    async getAlarm(): Promise<number | null> {
        return this.alarm;
    }

    async setAlarm(scheduledTime: number): Promise<void> {
        this.alarm = scheduledTime;
    }

    async deleteAlarm(): Promise<void> {
        this.alarm = null;
    }
}
