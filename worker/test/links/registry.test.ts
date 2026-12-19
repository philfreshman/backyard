import { afterEach, describe, expect, it, vi } from "vitest";
import { LinkRegistry } from "../../src/links/registry";
import { MemoryStorage } from "../support/memory-storage";

const registry = () => {
  const storage = new MemoryStorage();
  const links = new LinkRegistry({ storage } as unknown as DurableObjectState, {});
  return { links, storage };
};

const pending = (expiresAt: number) => ({ installationId: 555, ownerId: 1001, expiresAt });

afterEach(() => {
  vi.useRealTimers();
});

describe("LinkRegistry", () => {
  it("keeps links in its Durable Object storage", async () => {
    const { links } = registry();
    await links.putLink({ installationId: 555, deviceId: "device-1", ownerId: 1001 });

    expect(await links.getLink(555)).toEqual({
      installationId: 555,
      deviceId: "device-1",
      ownerId: 1001,
    });
  });

  it("hands out a pending link only once", async () => {
    const { links } = registry();
    await links.putPendingLink("nonce", pending(1));

    expect(await links.takePendingLink("nonce")).toBeDefined();
    expect(await links.takePendingLink("nonce")).toBeUndefined();
  });

  it("schedules a sweep for when a pending link expires", async () => {
    const { links, storage } = registry();

    await links.putPendingLink("nonce", pending(5_000));

    expect(await storage.getAlarm()).toBe(5_000);
  });

  it("keeps an earlier sweep that is already scheduled", async () => {
    const { links, storage } = registry();
    await links.putPendingLink("first", pending(5_000));

    await links.putPendingLink("second", pending(9_000));

    expect(await storage.getAlarm()).toBe(5_000);
  });

  it("sweeps expired pending links and reschedules for the next one", async () => {
    const { links, storage } = registry();
    await links.putPendingLink("expired", pending(5_000));
    await links.putPendingLink("later", pending(9_000));
    vi.useFakeTimers({ now: 5_000 });

    await links.alarm();

    expect(await storage.get("pending:expired")).toBeUndefined();
    expect(await storage.get("pending:later")).toBeDefined();
    expect(await storage.getAlarm()).toBe(9_000);
  });

  it("stops sweeping once no pending link is left", async () => {
    const { links, storage } = registry();
    await links.putPendingLink("expired", pending(5_000));
    vi.useFakeTimers({ now: 5_000 });

    await links.alarm();

    expect(await storage.getAlarm()).toBeNull();
  });
});
