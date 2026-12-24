import { env, runInDurableObject } from "cloudflare:test";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { LinkRegistry } from "../../src/links/registry";

let instance = 0;

/** Runs `test` inside a fresh, real LinkRegistry Durable Object. */
const withRegistry = (
    test: (links: LinkRegistry, storage: DurableObjectStorage) => Promise<void>,
): Promise<void> =>
    runInDurableObject(env.LINKS.get(env.LINKS.idFromName(`test-${instance++}`)), (links, state) =>
        test(links, state.storage),
    );

const pending = (expiresAt: number) => ({ installationId: 555, ownerId: 1001, expiresAt });

/** Durable Object alarms can't be in the past, so tests use times relative to now. */
const later = (ms: number) => Date.now() + ms;

afterEach(() => {
    vi.useRealTimers();
});

describe("LinkRegistry", () => {
    it("keeps links in its Durable Object storage", async () => {
        await withRegistry(async (links) => {
            await links.putLink({ installationId: 555, deviceId: "device-1", ownerId: 1001 });

            expect(await links.getLink(555)).toEqual({
                installationId: 555,
                deviceId: "device-1",
                ownerId: 1001,
            });
        });
    });

    it("hands out a pending link only once", async () => {
        await withRegistry(async (links) => {
            await links.putPendingLink("nonce", pending(1));

            expect(await links.takePendingLink("nonce")).toBeDefined();
            expect(await links.takePendingLink("nonce")).toBeUndefined();
        });
    });

    it("schedules a sweep for when a pending link expires", async () => {
        await withRegistry(async (links, storage) => {
            const expiresAt = later(60_000);

            await links.putPendingLink("nonce", pending(expiresAt));

            expect(await storage.getAlarm()).toBe(expiresAt);
        });
    });

    it("keeps an earlier sweep that is already scheduled", async () => {
        await withRegistry(async (links, storage) => {
            const first = later(60_000);
            await links.putPendingLink("first", pending(first));

            await links.putPendingLink("second", pending(first + 60_000));

            expect(await storage.getAlarm()).toBe(first);
        });
    });

    it("sweeps expired pending links and reschedules for the next one", async () => {
        await withRegistry(async (links, storage) => {
            const [first, second] = [later(60_000), later(120_000)];
            await links.putPendingLink("expired", pending(first));
            await links.putPendingLink("later", pending(second));
            vi.useFakeTimers({ now: first });

            await links.alarm();

            expect(await storage.get("pending:expired")).toBeUndefined();
            expect(await storage.get("pending:later")).toBeDefined();
            expect(await storage.getAlarm()).toBe(second);
        });
    });

    it("stops sweeping once no pending link is left", async () => {
        await withRegistry(async (links, storage) => {
            const expiresAt = later(60_000);
            await links.putPendingLink("expired", pending(expiresAt));
            vi.useFakeTimers({ now: expiresAt });

            await links.alarm();

            expect(await storage.getAlarm()).toBeNull();
        });
    });
});
