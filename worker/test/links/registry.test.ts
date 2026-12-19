import { describe, expect, it } from "vitest";
import { LinkRegistry } from "../../src/links/registry";
import { MemoryStorage } from "../support/memory-storage";

const registry = () =>
  new LinkRegistry({ storage: new MemoryStorage() } as unknown as DurableObjectState, {});

describe("LinkRegistry", () => {
  it("keeps links in its Durable Object storage", async () => {
    const links = registry();
    await links.putLink({ installationId: 555, deviceId: "device-1", ownerId: 1001 });

    expect(await links.getLink(555)).toEqual({
      installationId: 555,
      deviceId: "device-1",
      ownerId: 1001,
    });
  });

  it("hands out a pending link only once", async () => {
    const links = registry();
    await links.putPendingLink("nonce", { installationId: 555, ownerId: 1001, expiresAt: 1 });

    expect(await links.takePendingLink("nonce")).toBeDefined();
    expect(await links.takePendingLink("nonce")).toBeUndefined();
  });
});
