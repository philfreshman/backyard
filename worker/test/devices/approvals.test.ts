import { afterEach, describe, expect, it, vi } from "vitest";
import { connectAuthenticated, deviceSession, registeredDevice } from "../support/device-socket";

const approval = { runId: 42, repository: "octo/repo", image: "ghcr.io/x/y:1" };

afterEach(() => {
    vi.useRealTimers();
});

function advanceClock(ms: number) {
    vi.useFakeTimers({ toFake: ["Date"], now: Date.now() + ms });
}

describe("run approvals", () => {
    it("tells the device to prepare an approved run", async () => {
        const device = await registeredDevice();
        const connection = await connectAuthenticated(device);

        await deviceSession(device.id).approveRun(approval);

        expect(await connection.next()).toEqual({ type: "prepare", ...approval });
    });

    it("remembers approved runs", async () => {
        const device = await registeredDevice();
        const session = deviceSession(device.id);

        await session.approveRun(approval);

        expect(await session.approvedRun(42)).toEqual(approval);
        expect(await session.approvedRun(43)).toBeUndefined();
    });

    it("keeps the image only for a few minutes", async () => {
        const device = await registeredDevice();
        const session = deviceSession(device.id);
        await session.approveRun(approval);

        advanceClock(11 * 60_000);

        expect(await session.approvedRun(42)).toEqual({ runId: 42, repository: "octo/repo" });
    });

    it("forgets approvals after the GitHub queue timeout", async () => {
        const device = await registeredDevice();
        const session = deviceSession(device.id);
        await session.approveRun(approval);

        advanceClock(24 * 60 * 60_000 + 1);

        expect(await session.approvedRun(42)).toBeUndefined();
    });
});
