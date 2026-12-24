import { DurableObject } from "cloudflare:workers";
import {
    type Device,
    type Link,
    type LinkStore,
    type PendingLink,
    StorageLinkStore,
} from "./store";

/**
 * The single, strongly consistent home of all links. One instance (named "registry") serializes
 * every linking request, so a nonce can't be spent twice. An alarm deletes pending links that
 * were never confirmed once they expire.
 */
export class LinkRegistry extends DurableObject implements LinkStore {
    private readonly store = new StorageLinkStore(this.ctx.storage);

    async putPendingLink(nonce: string, pending: PendingLink): Promise<void> {
        await this.store.putPendingLink(nonce, pending);
        await this.scheduleSweep(pending.expiresAt);
    }

    takePendingLink(nonce: string): Promise<PendingLink | undefined> {
        return this.store.takePendingLink(nonce);
    }

    getDevice(deviceId: string): Promise<Device | undefined> {
        return this.store.getDevice(deviceId);
    }

    putDevice(deviceId: string, device: Device): Promise<void> {
        return this.store.putDevice(deviceId, device);
    }

    getLink(installationId: number): Promise<Link | undefined> {
        return this.store.getLink(installationId);
    }

    putLink(link: Link): Promise<void> {
        return this.store.putLink(link);
    }

    deleteLink(installationId: number): Promise<void> {
        return this.store.deleteLink(installationId);
    }

    override async alarm(): Promise<void> {
        const nextExpiry = await this.store.deleteExpiredPendingLinks(Date.now());
        if (nextExpiry === undefined) await this.ctx.storage.deleteAlarm();
        else await this.ctx.storage.setAlarm(nextExpiry);
    }

    private async scheduleSweep(at: number): Promise<void> {
        const scheduled = await this.ctx.storage.getAlarm();
        if (scheduled === null || scheduled > at) await this.ctx.storage.setAlarm(at);
    }
}
