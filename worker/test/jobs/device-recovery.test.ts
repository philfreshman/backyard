import { env, runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { afterEach, describe, expect, it, vi } from "vitest";
import { OFFLINE_GRACE_MS, START_TIMEOUT_MS } from "../../src/jobs/active-jobs";
import { connectAuthenticated, deviceSession, registeredDevice } from "../support/device-socket";

afterEach(() => {
    vi.useRealTimers();
});

function advanceClock(ms: number) {
    vi.useFakeTimers({ toFake: ["Date"], now: Date.now() + ms });
}

const tracked = (runId: number) => ({
    jobId: runId * 10,
    runId,
    runAttempt: 1,
    repository: "octo/repo",
    installationId: 555,
});

const recoveryOf = (runId: number) =>
    runInDurableObject(env.RUNS.get(env.RUNS.idFromName(String(runId))), (recovery) =>
        recovery.pending(),
    );

describe("DeviceSession recovering runs", () => {
    it("re-runs active runs on GitHub when the device stays offline", async () => {
        const device = await registeredDevice();
        const connection = await connectAuthenticated(device);
        await deviceSession(device.id).trackJob(tracked(101));
        await deviceSession(device.id).jobStatusChanged({
            jobId: 1010,
            runId: 101,
            runAttempt: 1,
            repository: "octo/repo",
            action: "in_progress",
        });
        connection.socket.close(1000, "bye");
        await connection.closed;
        await vi.waitFor(async () => expect(await deviceSession(device.id).isOnline()).toBe(false));
        await runDurableObjectAlarm(deviceSession(device.id));

        advanceClock(OFFLINE_GRACE_MS + 1);
        await runDurableObjectAlarm(deviceSession(device.id));

        expect(await recoveryOf(101)).toMatchObject({ runId: 101, rerun: true });
    });

    it("re-runs a run whose job the device never started", async () => {
        const device = await registeredDevice();
        const connection = await connectAuthenticated(device);
        await deviceSession(device.id).trackJob(tracked(102));

        advanceClock(START_TIMEOUT_MS + 1);
        connection.send({ type: "ping" });
        await connection.next();
        await runDurableObjectAlarm(deviceSession(device.id));

        expect(await recoveryOf(102)).toMatchObject({ runId: 102, rerun: true });
    });

    it("leaves runs alone while the device is online and working", async () => {
        const device = await registeredDevice();
        await connectAuthenticated(device);
        await deviceSession(device.id).trackJob(tracked(103));
        await deviceSession(device.id).jobStatusChanged({
            jobId: 1030,
            runId: 103,
            runAttempt: 1,
            repository: "octo/repo",
            action: "in_progress",
        });

        await runDurableObjectAlarm(deviceSession(device.id));

        expect(await recoveryOf(103)).toBeUndefined();
    });

    it("re-runs a run right away when the device couldn't start its job", async () => {
        const device = await registeredDevice();
        const connection = await connectAuthenticated(device);
        await deviceSession(device.id).trackJob(tracked(103));

        connection.send({ type: "job_finished", runId: 103, jobId: 1030, outcome: "not_started" });
        connection.send({ type: "ping" });
        await connection.next();

        expect(await recoveryOf(103)).toMatchObject({
            runId: 103,
            rerun: true,
            move: { fromAttempt: 1, reason: "job_not_started" },
        });
    });

    it("takes the report of an older app that sends a whole error text", async () => {
        const device = await registeredDevice();
        const connection = await connectAuthenticated(device);
        await deviceSession(device.id).trackJob(tracked(106));

        connection.send({
            type: "job_finished",
            runId: 106,
            jobId: 1060,
            outcome: "not_started",
            detail: "no space left on device; ".repeat(100),
        });
        connection.send({ type: "ping" });

        // An answer means that the connection is still there.
        expect(await Promise.race([connection.next(), connection.closed])).toEqual({
            type: "pong",
        });
        expect(await recoveryOf(106)).toMatchObject({
            rerun: true,
            move: { reason: "job_not_started" },
        });
    });

    it("stops tracking a job the device finished", async () => {
        const device = await registeredDevice();
        const connection = await connectAuthenticated(device);
        await deviceSession(device.id).trackJob(tracked(104));

        connection.send({ type: "job_finished", runId: 104, jobId: 1040, outcome: "failed" });
        connection.send({ type: "ping" });
        await connection.next();
        advanceClock(START_TIMEOUT_MS + 1);
        connection.send({ type: "ping" });
        await connection.next();
        await runDurableObjectAlarm(deviceSession(device.id));

        expect(await recoveryOf(104)).toBeUndefined();
    });

    it("ignores a finished job it doesn't track", async () => {
        const device = await registeredDevice();
        const connection = await connectAuthenticated(device);

        connection.send({ type: "job_finished", runId: 105, jobId: 1050, outcome: "not_started" });
        connection.send({ type: "ping" });
        await connection.next();

        expect(await recoveryOf(105)).toBeUndefined();
    });
});
