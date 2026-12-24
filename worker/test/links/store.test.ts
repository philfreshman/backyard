import { describe, expect, it } from "vitest";
import { StorageLinkStore } from "../../src/links/store";
import { MemoryStorage } from "../support/memory-storage";

const pending = { installationId: 555, ownerId: 1001, expiresAt: 1_000 };

describe("StorageLinkStore", () => {
    it("hands out a pending link only once", async () => {
        const store = new StorageLinkStore(new MemoryStorage());
        await store.putPendingLink("nonce", pending);

        expect(await store.takePendingLink("nonce")).toEqual(pending);
        expect(await store.takePendingLink("nonce")).toBeUndefined();
    });

    it("stores links by installation and devices by ID", async () => {
        const store = new StorageLinkStore(new MemoryStorage());
        const publicKey = new Uint8Array([1, 2, 3]);

        await store.putDevice("device-1", { publicKey });
        await store.putLink({ installationId: 555, deviceId: "device-1", ownerId: 1001 });

        expect(await store.getDevice("device-1")).toEqual({ publicKey });
        expect(await store.getLink(555)).toEqual({
            installationId: 555,
            deviceId: "device-1",
            ownerId: 1001,
        });
    });

    it("removes a link", async () => {
        const store = new StorageLinkStore(new MemoryStorage());
        await store.putLink({ installationId: 555, deviceId: "device-1", ownerId: 1001 });

        await store.deleteLink(555);

        expect(await store.getLink(555)).toBeUndefined();
    });

    it("keeps only IDs and the public key", async () => {
        const storage = new MemoryStorage();
        const store = new StorageLinkStore(storage);
        await store.putDevice("device-1", { publicKey: new Uint8Array([1]) });
        await store.putLink({ installationId: 555, deviceId: "device-1", ownerId: 1001 });

        expect([...storage.entries.keys()].sort()).toEqual(["device:device-1", "installation:555"]);
    });
});

describe("StorageLinkStore.deleteExpiredPendingLinks", () => {
    it("drops pending links that can no longer be confirmed and keeps the rest", async () => {
        const storage = new MemoryStorage();
        const store = new StorageLinkStore(storage);
        await store.putPendingLink("old", { ...pending, expiresAt: 1_000 });
        await store.putPendingLink("new", { ...pending, expiresAt: 3_000 });
        await store.putLink({ installationId: 555, deviceId: "device-1", ownerId: 1001 });

        await store.deleteExpiredPendingLinks(2_000);

        expect([...storage.entries.keys()].sort()).toEqual(["installation:555", "pending:new"]);
    });

    it("returns when the next remaining pending link expires", async () => {
        const store = new StorageLinkStore(new MemoryStorage());
        await store.putPendingLink("a", { ...pending, expiresAt: 5_000 });
        await store.putPendingLink("b", { ...pending, expiresAt: 3_000 });

        expect(await store.deleteExpiredPendingLinks(2_000)).toBe(3_000);
    });

    it("returns undefined when no pending link is left", async () => {
        const store = new StorageLinkStore(new MemoryStorage());
        await store.putPendingLink("a", { ...pending, expiresAt: 1_000 });

        expect(await store.deleteExpiredPendingLinks(1_000)).toBeUndefined();
    });
});
