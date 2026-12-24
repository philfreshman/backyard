import { runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { RunRefusal } from "../../src/devices/protocol";
import {
    DELIVERY_TTL_MS,
    MAX_DELIVERIES,
    MAX_SOMEONE_ELSES_REFUSALS,
} from "../../src/devices/session";
import { OFFLINE_GRACE_MS } from "../../src/jobs/active-jobs";
import { connectAuthenticated, deviceSession, registeredDevice } from "../support/device-socket";

type Device = Awaited<ReturnType<typeof registeredDevice>>;

afterEach(() => {
    vi.useRealTimers();
});

/** Moves the clock (only Date) forward, as seen by the Durable Object. */
function advanceClock(ms: number) {
    vi.useFakeTimers({ toFake: ["Date"], now: Date.now() + ms });
}

const REPOSITORY = "octo/secret-project";

/** The worker hands the job to the device, as after its `queued` webhook. */
const giveJob = (device: Device, jobId: number) =>
    deviceSession(device.id).trackJob({
        jobId,
        runId: 42,
        runAttempt: 2,
        repository: REPOSITORY,
        installationId: 555,
    });

/** GitHub says that the job failed. */
const jobFails = (device: Device, jobId: number) =>
    deviceSession(device.id).jobStatusChanged({
        jobId,
        runId: 42,
        runAttempt: 2,
        repository: REPOSITORY,
        action: "completed",
        conclusion: "failure",
        startedAt: 1_000,
        completedAt: 61_000,
        name: "test",
        workflow: "CI",
        branch: "secret-branch",
        commit: "0123abc",
    });

/** The message about a kept result: what the app doesn't know yet, and no names. */
const keptResult = (jobId: number) => ({
    type: "job_status",
    action: "completed",
    jobId,
    runId: 42,
    runAttempt: 2,
    conclusion: "failure",
    startedAt: 1_000,
    completedAt: 61_000,
    delivery: `job:${jobId}`,
});

const stored = (device: Device) =>
    runInDurableObject(deviceSession(device.id), async (_session, state) =>
        JSON.stringify([...(await state.storage.list())]),
    );

const nextAlarm = (device: Device) =>
    runInDurableObject(deviceSession(device.id), (_session, state) => state.storage.getAlarm());

type Connection = Awaited<ReturnType<typeof connectAuthenticated>>;

/** The next message, or `pong` if the worker has nothing more to say. */
async function nextOrPong(connection: Connection) {
    connection.send({ type: "ping" });
    return connection.next();
}

async function disconnect(device: Device, connection: Connection) {
    connection.socket.close(1000, "bye");
    await connection.closed;
    await vi.waitFor(async () => expect(await deviceSession(device.id).isOnline()).toBe(false));
}

describe("the result of a job", () => {
    it("reaches a device that was offline once it is back, without any names", async () => {
        const device = await registeredDevice();
        await giveJob(device, 1);
        await jobFails(device, 1);
        expect(await stored(device)).not.toContain("secret");

        const connection = await connectAuthenticated(device);

        expect(await connection.next()).toEqual(keptResult(1));
    });

    it("is sent again until the app has it", async () => {
        const device = await registeredDevice();
        await giveJob(device, 1);
        await jobFails(device, 1);
        const first = await connectAuthenticated(device);
        await first.next();
        await disconnect(device, first);

        const second = await connectAuthenticated(device);
        expect(await second.next()).toEqual(keptResult(1));
        second.send({ type: "received", delivery: "job:1" });
        expect(await nextOrPong(second)).toEqual({ type: "pong" });
        await disconnect(device, second);

        const third = await connectAuthenticated(device);
        expect(await nextOrPong(third)).toEqual({ type: "pong" });
        expect(await stored(device)).toBe("[]");
    });

    it("is kept although the device is online, as the connection may be dead", async () => {
        const device = await registeredDevice();
        const connection = await connectAuthenticated(device);
        await giveJob(device, 1);

        await jobFails(device, 1);

        expect(await connection.next()).toMatchObject({ name: "test", delivery: "job:1" });
        expect(await nextOrPong(await connectAuthenticated(device))).toEqual(keptResult(1));
    });

    it("is kept for a job whose runner has already exited", async () => {
        const device = await registeredDevice();
        const connection = await connectAuthenticated(device);
        await giveJob(device, 1);
        connection.send({ type: "job_finished", runId: 42, jobId: 1, outcome: "succeeded" });
        await nextOrPong(connection);
        await disconnect(device, connection);

        await jobFails(device, 1);

        expect(await (await connectAuthenticated(device)).next()).toEqual(keptResult(1));
    });

    it("is kept for a job that went to GitHub because the device was gone", async () => {
        const device = await registeredDevice();
        await giveJob(device, 1);
        await runDurableObjectAlarm(deviceSession(device.id));
        advanceClock(OFFLINE_GRACE_MS + 1);
        await runDurableObjectAlarm(deviceSession(device.id));

        await jobFails(device, 1);

        expect(await (await connectAuthenticated(device)).next()).toEqual(keptResult(1));
    });

    it("isn't kept for a job the device never got", async () => {
        const device = await registeredDevice();
        await giveJob(device, 1);
        await deviceSession(device.id).untrackJob(1);

        await jobFails(device, 1);
        await jobFails(device, 2);

        expect(await stored(device)).toBe("[]");
    });
});

const refusal = (runId: number, change: Partial<RunRefusal> = {}): RunRefusal => ({
    runId,
    runAttempt: 1,
    repository: REPOSITORY,
    workflowFile: "ci.yml",
    reason: "device_offline",
    ...change,
});

const refuse = (device: Device, runId: number, change?: Partial<RunRefusal>) =>
    deviceSession(device.id).runRefused(refusal(runId, change));

const someoneElses = (device: Device, runId: number) =>
    refuse(device, runId, { reason: "actor_not_owner" });

/** Every message the worker has kept for the device. */
async function keptMessages(device: Device) {
    const connection = await connectAuthenticated(device);
    const messages = [];
    let message = await nextOrPong(connection);
    while (message.type !== "pong") {
        messages.push(message);
        message = await connection.next();
    }
    return messages;
}

describe("why a run went to GitHub", () => {
    it("reaches a device that was offline once it is back, with the time it happened", async () => {
        const device = await registeredDevice();
        advanceClock(0);
        const refusedAt = Date.now();
        await refuse(device, 42);
        advanceClock(60_000);

        const connection = await connectAuthenticated(device);

        expect(await connection.next()).toEqual({
            type: "run_refused",
            ...refusal(42),
            refusedAt,
            delivery: "run:42:1",
        });
    });

    it("is deleted once the app has it", async () => {
        const device = await registeredDevice();
        await refuse(device, 42);
        await someoneElses(device, 43);
        const connection = await connectAuthenticated(device);

        connection.send({ type: "received", delivery: "run:42:1" });
        connection.send({ type: "received", delivery: "run:43:1" });

        await vi.waitFor(async () => expect(await stored(device)).toBe("[]"));
    });

    it("is kept although the device is online, as the connection may be dead", async () => {
        const device = await registeredDevice();
        const connection = await connectAuthenticated(device);

        await refuse(device, 42);

        expect(await connection.next()).toMatchObject({ runId: 42, delivery: "run:42:1" });
        expect(await keptMessages(device)).toMatchObject([{ runId: 42, delivery: "run:42:1" }]);
    });

    it("stays when the app confirms an earlier attempt of the run", async () => {
        const device = await registeredDevice();
        await refuse(device, 42);
        await refuse(device, 42, { runAttempt: 2 });
        const connection = await connectAuthenticated(device);

        connection.send({ type: "received", delivery: "run:42:1" });

        await vi.waitFor(async () => expect(await stored(device)).not.toContain("run:42:1"));
        expect(await stored(device)).toContain("run:42:2");
    });

    it("isn't pushed out by other people's runs, and pushes out no result of a job", async () => {
        const device = await registeredDevice();
        await giveJob(device, 1);
        await jobFails(device, 1);
        await refuse(device, 42);
        for (let run = 1; run <= MAX_DELIVERIES + 1; run++) {
            advanceClock(1);
            await someoneElses(device, 1_000 + run);
        }

        const messages = await keptMessages(device);

        expect(messages).toContainEqual(keptResult(1));
        expect(messages).toContainEqual(expect.objectContaining({ delivery: "run:42:1" }));
        expect(messages).toHaveLength(2 + MAX_SOMEONE_ELSES_REFUSALS);
    });
});

describe("what a device never fetches", () => {
    it("is deleted after a while, and leaves no alarm behind", async () => {
        const device = await registeredDevice();
        await giveJob(device, 1);
        await jobFails(device, 1);
        await refuse(device, 42);
        await someoneElses(device, 43);
        expect(await nextAlarm(device)).toBeGreaterThan(Date.now() + DELIVERY_TTL_MS - 60_000);

        advanceClock(DELIVERY_TTL_MS + 1);
        await runDurableObjectAlarm(deviceSession(device.id));

        expect(await stored(device)).toBe("[]");
        expect(await nextAlarm(device)).toBeNull();
    });

    it("is limited in number: the oldest make room", async () => {
        const device = await registeredDevice();
        for (let jobId = 1; jobId <= MAX_DELIVERIES + 1; jobId++) {
            advanceClock(1);
            await giveJob(device, jobId);
            await jobFails(device, jobId);
        }

        const connection = await connectAuthenticated(device);

        expect(await connection.next()).toEqual(keptResult(2));
    });
});
