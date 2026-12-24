/** The subset of Durable Object storage the link store needs. */
export interface KeyValueStorage {
    get<T>(key: string): Promise<T | undefined>;
    put<T>(key: string, value: T): Promise<void>;
    delete(key: string): Promise<boolean>;
    list<T>(options: { prefix: string }): Promise<Map<string, T>>;
}

/** An installation the installer authorized, waiting for their device to confirm. */
export interface PendingLink {
    installationId: number;
    /** Numeric GitHub user ID of the installer, never the login. */
    ownerId: number;
    /** Epoch milliseconds after which the nonce is no longer accepted. */
    expiresAt: number;
}

export interface Link {
    installationId: number;
    deviceId: string;
    ownerId: number;
}

export interface Device {
    publicKey: Uint8Array;
}

export interface LinkStore {
    putPendingLink(nonce: string, pending: PendingLink): Promise<void>;
    /** Returns the pending link and removes it, so a nonce works at most once. */
    takePendingLink(nonce: string): Promise<PendingLink | undefined>;
    getDevice(deviceId: string): Promise<Device | undefined>;
    putDevice(deviceId: string, device: Device): Promise<void>;
    getLink(installationId: number): Promise<Link | undefined>;
    putLink(link: Link): Promise<void>;
    deleteLink(installationId: number): Promise<void>;
}

const PENDING_PREFIX = "pending:";
const pendingKey = (nonce: string) => `${PENDING_PREFIX}${nonce}`;
const deviceKey = (deviceId: string) => `device:${deviceId}`;
const linkKey = (installationId: number) => `installation:${installationId}`;

/**
 * Link store on top of key-value storage. Durable Object storage runs one request's operations
 * without interleaving others, which makes `takePendingLink` atomic.
 */
export class StorageLinkStore implements LinkStore {
    constructor(private readonly storage: KeyValueStorage) {}

    putPendingLink(nonce: string, pending: PendingLink): Promise<void> {
        return this.storage.put(pendingKey(nonce), pending);
    }

    async takePendingLink(nonce: string): Promise<PendingLink | undefined> {
        const pending = await this.storage.get<PendingLink>(pendingKey(nonce));
        if (pending) await this.storage.delete(pendingKey(nonce));
        return pending;
    }

    /**
     * Deletes pending links that expired by `now`, so unconfirmed installs don't linger.
     * Returns when the next remaining one expires, if any.
     */
    async deleteExpiredPendingLinks(now: number): Promise<number | undefined> {
        let nextExpiry: number | undefined;
        const pendingLinks = await this.storage.list<PendingLink>({ prefix: PENDING_PREFIX });
        for (const [key, { expiresAt }] of pendingLinks) {
            if (expiresAt <= now) await this.storage.delete(key);
            else nextExpiry = Math.min(nextExpiry ?? expiresAt, expiresAt);
        }
        return nextExpiry;
    }

    getDevice(deviceId: string): Promise<Device | undefined> {
        return this.storage.get<Device>(deviceKey(deviceId));
    }

    putDevice(deviceId: string, device: Device): Promise<void> {
        return this.storage.put(deviceKey(deviceId), device);
    }

    getLink(installationId: number): Promise<Link | undefined> {
        return this.storage.get<Link>(linkKey(installationId));
    }

    putLink(link: Link): Promise<void> {
        return this.storage.put(linkKey(link.installationId), link);
    }

    async deleteLink(installationId: number): Promise<void> {
        await this.storage.delete(linkKey(installationId));
    }
}
