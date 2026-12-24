interface StoredEntry<T> {
    storedAt: number;
    value: T;
}

export interface EntryLimits {
    /** How long an entry is kept. */
    ttlMs: number;
    /** The oldest entry makes room for one more than this. */
    max: number;
}

/** Entries in Durable Object storage that go away by themselves, so nothing piles up. */
export class ExpiringEntries<T> {
    constructor(
        private readonly storage: DurableObjectStorage,
        /** What the storage keys start with; no other entries may use it. */
        private readonly prefix: string,
        private readonly limits: EntryLimits,
        private readonly now: () => number = () => Date.now(),
    ) {}

    /** Stores an entry, in place of an earlier one with the same ID. */
    async put(id: string, value: T): Promise<void> {
        await this.storage.put<StoredEntry<T>>(this.prefix + id, { storedAt: this.now(), value });
        const surplus = (await this.oldestFirst()).slice(0, -this.limits.max);
        await this.storage.delete(surplus.map(([key]) => key));
    }

    /** Deletes an entry. Returns whether there was one. */
    async delete(id: string): Promise<boolean> {
        return this.storage.delete(this.prefix + id);
    }

    /** The IDs and values that haven't expired, oldest first. */
    async list(): Promise<[id: string, value: T][]> {
        const entries = (await this.oldestFirst()).filter(([, entry]) => !this.isExpired(entry));
        return entries.map(([key, { value }]) => [key.slice(this.prefix.length), value]);
    }

    /** Deletes expired entries; returns when the next one expires. */
    async sweep(): Promise<number | undefined> {
        const entries = await this.oldestFirst();
        const expired = entries.filter(([, entry]) => this.isExpired(entry));
        await this.storage.delete(expired.map(([key]) => key));
        const next = entries[expired.length];
        return next && next[1].storedAt + this.limits.ttlMs;
    }

    private async oldestFirst(): Promise<[key: string, entry: StoredEntry<T>][]> {
        const entries = await this.storage.list<StoredEntry<T>>({ prefix: this.prefix });
        return [...entries].sort(([, a], [, b]) => a.storedAt - b.storedAt);
    }

    private isExpired({ storedAt }: StoredEntry<T>): boolean {
        return this.now() - storedAt >= this.limits.ttlMs;
    }
}
