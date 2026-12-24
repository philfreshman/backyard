import { runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { afterEach, describe, expect, it, vi } from "vitest";
import { CloseCode } from "../../src/devices/protocol";
import {
    connectAuthenticated,
    connectRequest,
    deviceSession,
    openSocket,
    registeredDevice,
} from "../support/device-socket";

const job = {
    runId: 42,
    jobId: 9001,
    runAttempt: 1,
    repository: "octo/repo",
    triggeringActor: "octocat",
    labels: ["backyard-42"],
    image: "ghcr.io/catthehacker/ubuntu:act-24.04",
};

afterEach(() => {
    vi.useRealTimers();
});

/** Moves the clock (only Date) forward, as seen by the Durable Object. */
function advanceClock(ms: number) {
    vi.useFakeTimers({ toFake: ["Date"], now: Date.now() + ms });
}

describe("connecting", () => {
    it("rejects requests that aren't WebSocket upgrades", async () => {
        const device = await registeredDevice();

        expect((await connectRequest(device.id, {})).status).toBe(426);
    });

    it("rejects an invalid device ID", async () => {
        expect((await connectRequest("not-a-device-id")).status).toBe(400);
    });

    it("rejects a device that was never linked", async () => {
        expect((await connectRequest("A".repeat(43))).status).toBe(404);
    });

    it("starts with a challenge", async () => {
        const device = await registeredDevice();
        const connection = await openSocket(device.id);

        expect(await connection.next()).toEqual({ type: "challenge", nonce: expect.any(String) });
    });
});

describe("handshake", () => {
    it("marks the device online once it signs the challenge", async () => {
        const device = await registeredDevice();

        await connectAuthenticated(device);

        expect(await deviceSession(device.id).isOnline()).toBe(true);
    });

    it("closes the socket on a bad signature", async () => {
        const device = await registeredDevice();
        const connection = await openSocket(device.id);
        await connection.next();

        connection.send({ type: "auth", signature: await device.sign("something else") });

        expect((await connection.closed).code).toBe(CloseCode.AuthenticationFailed);
        expect(await deviceSession(device.id).isOnline()).toBe(false);
    });

    it("closes the socket when another key signs the challenge", async () => {
        const [device, impostor] = [await registeredDevice(), await registeredDevice()];
        const connection = await openSocket(device.id);
        const { nonce } = await connection.next();

        connection.send({
            type: "auth",
            signature: await impostor.sign(`backyard-ci:connect:${device.id}:${nonce}`),
        });

        expect((await connection.closed).code).toBe(CloseCode.AuthenticationFailed);
    });

    it("closes the socket when anything but auth comes first", async () => {
        const device = await registeredDevice();
        const connection = await openSocket(device.id);
        await connection.next();

        connection.send({ type: "ping" });

        expect((await connection.closed).code).toBe(CloseCode.AuthenticationFailed);
    });

    it("closes a socket that doesn't authenticate in time", async () => {
        const device = await registeredDevice();
        const connection = await openSocket(device.id);
        await connection.next();

        advanceClock(11_000);
        await runDurableObjectAlarm(deviceSession(device.id));

        expect((await connection.closed).code).toBe(CloseCode.Timeout);
    });
});

describe("heartbeat", () => {
    it("answers a ping with a pong", async () => {
        const connection = await connectAuthenticated(await registeredDevice());

        connection.send({ type: "ping" });

        expect(await connection.next()).toEqual({ type: "pong" });
    });

    it("closes the connection and goes offline after a missed heartbeat", async () => {
        const device = await registeredDevice();
        const connection = await connectAuthenticated(device);

        advanceClock(61_000);
        await runDurableObjectAlarm(deviceSession(device.id));

        expect((await connection.closed).code).toBe(CloseCode.Timeout);
        expect(await deviceSession(device.id).isOnline()).toBe(false);
    });

    it("reports offline as soon as the heartbeat is overdue", async () => {
        const device = await registeredDevice();
        await connectAuthenticated(device);

        advanceClock(61_000);

        expect(await deviceSession(device.id).isOnline()).toBe(false);
    });

    it("stays online while pings keep coming", async () => {
        const device = await registeredDevice();
        const connection = await connectAuthenticated(device);

        advanceClock(40_000);
        connection.send({ type: "ping" });
        await connection.next();
        advanceClock(40_000);

        expect(await deviceSession(device.id).isOnline()).toBe(true);
    });

    it("goes offline when the device disconnects", async () => {
        const device = await registeredDevice();
        const connection = await connectAuthenticated(device);

        connection.socket.close(1000, "bye");
        await connection.closed;

        await vi.waitFor(async () => expect(await deviceSession(device.id).isOnline()).toBe(false));
    });
});

describe("disconnecting without a close code", () => {
    it("goes offline and accepts the next connection", async () => {
        const device = await registeredDevice();
        const first = await connectAuthenticated(device);

        first.socket.close();
        await first.closed;

        await vi.waitFor(async () => expect(await deviceSession(device.id).isOnline()).toBe(false));
        await connectAuthenticated(device);
        expect(await deviceSession(device.id).isOnline()).toBe(true);
    });
});

describe("reconnecting", () => {
    it("works with the same key, without relinking", async () => {
        const device = await registeredDevice();
        const first = await connectAuthenticated(device);
        first.socket.close(1000, "network lost");
        await first.closed;

        const second = await connectAuthenticated(device);

        expect(await deviceSession(device.id).isOnline()).toBe(true);
        expect(await deviceSession(device.id).pushJob(job)).toBe(true);
        expect(await second.next()).toEqual({ type: "job", ...job });
    });

    it("replaces a connection that is still open", async () => {
        const device = await registeredDevice();
        const stale = await connectAuthenticated(device);

        const fresh = await connectAuthenticated(device);

        expect((await stale.closed).code).toBe(CloseCode.Replaced);
        await deviceSession(device.id).pushJob(job);
        expect(await fresh.next()).toEqual({ type: "job", ...job });
    });
});

describe("replaced connections", () => {
    it("sends to the new connection while the replaced one is still closing", async () => {
        const device = await registeredDevice();
        const stale = await connectAuthenticated(device);
        const fresh = await connectAuthenticated(device);

        // No waiting for the replaced socket to finish closing.
        expect(await deviceSession(device.id).pushJob(job)).toBe(true);

        expect(await fresh.next()).toEqual({ type: "job", ...job });
        expect((await stale.closed).code).toBe(CloseCode.Replaced);
    });
});

describe("pushJob", () => {
    it("sends the job to the connected device", async () => {
        const device = await registeredDevice();
        const connection = await connectAuthenticated(device);

        expect(await deviceSession(device.id).pushJob({ ...job, jitConfig: "base64-config" })).toBe(
            true,
        );

        expect(await connection.next()).toEqual({
            type: "job",
            ...job,
            jitConfig: "base64-config",
        });
    });

    it("reports false when the device is offline", async () => {
        const device = await registeredDevice();

        expect(await deviceSession(device.id).pushJob(job)).toBe(false);
    });

    it("never sends jobs to a socket that hasn't authenticated", async () => {
        const device = await registeredDevice();
        const connection = await openSocket(device.id);
        await connection.next();

        expect(await deviceSession(device.id).pushJob(job)).toBe(false);
    });
});

describe("what the worker can tell", () => {
    it("is named once the device is online", async () => {
        const device = await registeredDevice();
        const connection = await openSocket(device.id);
        const { nonce } = await connection.next();

        connection.send({
            type: "auth",
            signature: await device.sign(`backyard-ci:connect:${device.id}:${nonce}`),
        });

        expect(await connection.next()).toEqual({
            type: "ready",
            features: ["run_refused", "job_conclusion", "pause", "deliveries"],
        });
    });
});

describe("runRefused", () => {
    const refusal = {
        runId: 42,
        runAttempt: 1,
        repository: "octo/repo",
        reason: "actor_not_owner",
    } as const;

    it("tells the connected device", async () => {
        const device = await registeredDevice();
        const connection = await connectAuthenticated(device);

        await deviceSession(device.id).runRefused(refusal);

        expect(await connection.next()).toMatchObject({ type: "run_refused", ...refusal });
    });
});

describe("JIT configs", () => {
    it("are sent to the device but never stored", async () => {
        const device = await registeredDevice();
        const connection = await connectAuthenticated(device);

        await deviceSession(device.id).pushJob({ ...job, jitConfig: "secret-jit-config" });
        await connection.next();

        const stored = await runInDurableObject(
            deviceSession(device.id),
            async (_session, state) => [...(await state.storage.list()).values()],
        );
        expect(JSON.stringify(stored)).not.toContain("secret-jit-config");
    });
});
