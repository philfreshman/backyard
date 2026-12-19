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
