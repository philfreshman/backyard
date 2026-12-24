import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { PAUSE_LEASE_MS } from "../../src/devices/protocol";
import {
    connectAuthenticated,
    deviceSession,
    openSocket,
    registeredDevice,
} from "../support/device-socket";
import { mockGlobalFetch } from "../support/global-fetch";

const REPOSITORY = "octo/repo";
const approval = (runId: number) => ({ runId, repository: REPOSITORY });

/** What GitHub says about each run; a run that isn't listed is unknown to it. */
let runStatus: Map<number, string>;
/** Set to hold GitHub's answers back until `release` is called. */
let github: { held?: Promise<void>; requests: number; down: boolean };

beforeEach(() => {
    runStatus = new Map();
    github = { requests: 0, down: false };
    mockGlobalFetch(async (input, init) => {
        const { pathname } = new URL(new Request(input, init).url);
        github.requests++;
        await github.held;
        if (github.down) return new Response("unavailable", { status: 503 });
        if (pathname.endsWith("/installation")) return Response.json({ id: 555 });
        if (pathname.endsWith("/access_tokens")) return Response.json({ token: "installation" });
        const id = Number(pathname.split("/").at(-1));
        const status = runStatus.get(id);
        if (!status) return new Response("not found", { status: 404 });
        const [actor, repository] = [{ id: 1001, login: "octo" }, { id: 7 }];
        return Response.json({
            id,
            event: "push",
            status,
            actor,
            triggering_actor: actor,
            repository,
            head_repository: repository,
        });
    });
});

afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
});

function advanceClock(ms: number) {
    vi.useFakeTimers({ toFake: ["Date"], now: Date.now() + ms });
}

async function onlineDevice() {
    const device = await registeredDevice();
    const connection = await connectAuthenticated(device);
    return { device, connection, session: deviceSession(device.id) };
}

type Session = ReturnType<typeof deviceSession>;
type Connection = Awaited<ReturnType<typeof connectAuthenticated>>;

/** Approves a run and takes the `prepare` message off the connection. */
async function approve(session: Session, connection: Connection, runId: number) {
    expect(await session.approveRun(approval(runId))).toBe(true);
    expect(await connection.next()).toMatchObject({ type: "prepare", runId });
}

describe("pausing", () => {
    it("ends with its connection, even while a replaced one is still closing", async () => {
        const { device, connection, session } = await onlineDevice();
        connection.send({ type: "pause", id: 1, onlyIfIdle: false });
        await connection.next();

        const fresh = await connectAuthenticated(device);

        await approve(session, fresh, 42);
    });

    it("stops new runs, and says that none is left", async () => {
        const { connection, session } = await onlineDevice();

        connection.send({ type: "pause", id: 1 });

        expect(await connection.next()).toEqual({
            type: "pause_state",
            id: 1,
            paused: true,
            openRuns: 0,
        });
        expect(await session.approveRun(approval(42))).toBe(false);
        expect(await session.approvedRun(42)).toBeUndefined();
    });

    it("counts approved runs that GitHub hasn't finished", async () => {
        const { connection, session } = await onlineDevice();
        await approve(session, connection, 41);
        await approve(session, connection, 42);
        await approve(session, connection, 43);
        runStatus.set(41, "completed").set(42, "in_progress").set(43, "queued");

        connection.send({ type: "pause", id: 1 });

        expect(await connection.next()).toMatchObject({ paused: true, openRuns: 2 });
    });

    it("doesn't wait for a run that GitHub no longer knows", async () => {
        const { connection, session } = await onlineDevice();
        await approve(session, connection, 42);

        connection.send({ type: "pause", id: 1 });

        expect(await connection.next()).toMatchObject({ openRuns: 0 });
    });

    it("counts a run as open while GitHub can't be asked", async () => {
        const { connection, session } = await onlineDevice();
        await approve(session, connection, 42);
        github.down = true;

        connection.send({ type: "pause", id: 1 });

        expect(await connection.next()).toMatchObject({ paused: true, openRuns: 1 });
    });

    it("asks GitHub about a finished run only once, until it gets another job", async () => {
        const { connection, session } = await onlineDevice();
        await approve(session, connection, 42);
        runStatus.set(42, "completed");
        connection.send({ type: "pause", id: 1 });
        await connection.next();
        const asked = github.requests;

        connection.send({ type: "pause", id: 2 });
        expect(await connection.next()).toMatchObject({ id: 2, openRuns: 0 });
        expect(github.requests).toBe(asked);

        // "Re-run failed jobs" starts jobs of the same run without asking `pick` again.
        runStatus.set(42, "in_progress");
        await session.trackJob({
            jobId: 9001,
            runId: 42,
            repository: REPOSITORY,
            installationId: 555,
        });
        connection.send({ type: "pause", id: 3 });
        expect(await connection.next()).toMatchObject({ id: 3, openRuns: 1 });
    });

    it("counts runs beyond the ones it can check at once as open", async () => {
        const { connection, session } = await onlineDevice();
        for (let runId = 1; runId <= 12; runId++) {
            await approve(session, connection, runId);
            runStatus.set(runId, "completed");
        }

        connection.send({ type: "pause", id: 1 });
        expect(await connection.next()).toMatchObject({ openRuns: 2 });

        connection.send({ type: "pause", id: 2 });
        expect(await connection.next()).toMatchObject({ openRuns: 0 });
    });

    it("still delivers the jobs of approved runs", async () => {
        const { connection, session } = await onlineDevice();
        connection.send({ type: "pause", id: 1 });
        await connection.next();
        const run = { runId: 42, runAttempt: 1, repository: REPOSITORY };
        const job = { ...run, jobId: 9001, labels: ["backyard-42"] };

        expect(await session.pushJob(job)).toBe(true);

        expect(await connection.next()).toEqual({ type: "job", ...job });
    });
});

describe("pausing only a device without work", () => {
    it("pauses when no approved run is open", async () => {
        const { connection, session } = await onlineDevice();

        connection.send({ type: "pause", id: 1, onlyIfIdle: true });

        expect(await connection.next()).toEqual({
            type: "pause_state",
            id: 1,
            paused: true,
            openRuns: 0,
        });
        expect(await session.approveRun(approval(42))).toBe(false);
    });

    it("leaves a device with an open run as it is", async () => {
        const { connection, session } = await onlineDevice();
        await approve(session, connection, 42);
        runStatus.set(42, "in_progress");

        connection.send({ type: "pause", id: 1, onlyIfIdle: true });

        expect(await connection.next()).toEqual({
            type: "pause_state",
            id: 1,
            paused: false,
            openRuns: 1,
        });
        await approve(session, connection, 43);
    });

    it("notices a run that is approved while it asks GitHub", async () => {
        const { connection, session } = await onlineDevice();
        await approve(session, connection, 42);
        runStatus.set(42, "completed");
        let release = () => {};
        github.held = new Promise((resolve) => {
            release = resolve;
        });

        connection.send({ type: "pause", id: 1, onlyIfIdle: true });
        await vi.waitFor(() => expect(github.requests).toBe(1));
        await approve(session, connection, 43);
        release();

        expect(await connection.next()).toMatchObject({ paused: false, openRuns: 1 });
    });
});

describe("taking runs again", () => {
    async function pausedDevice() {
        const online = await onlineDevice();
        online.connection.send({ type: "pause", id: 1 });
        await online.connection.next();
        return online;
    }

    it("resumes when the device says so", async () => {
        const { connection, session } = await pausedDevice();

        connection.send({ type: "resume" });

        await vi.waitFor(async () => expect(await session.approveRun(approval(42))).toBe(true));
    });

    it("ignores a pause that was taken back while GitHub was asked", async () => {
        const { connection, session } = await onlineDevice();
        await approve(session, connection, 42);
        runStatus.set(42, "completed");
        let release = () => {};
        github.held = new Promise((resolve) => {
            release = resolve;
        });

        connection.send({ type: "pause", id: 1, onlyIfIdle: true });
        await vi.waitFor(() => expect(github.requests).toBe(1));
        connection.send({ type: "resume" });
        connection.send({ type: "ping" });
        expect(await connection.next()).toEqual({ type: "pong" });
        release();
        connection.send({ type: "pause", id: 2, onlyIfIdle: true });

        expect(await connection.next()).toMatchObject({ type: "pause_state", id: 2 });
    });

    it("resumes when the device doesn't renew the pause", async () => {
        const { connection, session } = await pausedDevice();

        advanceClock(PAUSE_LEASE_MS);
        connection.send({ type: "ping" });
        await connection.next();

        expect(await session.approveRun(approval(42))).toBe(true);
    });

    it("stays paused while the device is only sending its heartbeat", async () => {
        const { connection, session } = await pausedDevice();

        connection.send({ type: "ping" });
        await connection.next();

        expect(await session.approveRun(approval(42))).toBe(false);
    });

    it("resumes after a reconnect, so that a crashed app can't stay paused", async () => {
        const { device, session } = await pausedDevice();

        await connectAuthenticated(device);

        expect(await session.approveRun(approval(42))).toBe(true);
    });
});

it("doesn't let a socket pause that hasn't authenticated", async () => {
    const device = await registeredDevice();
    const connection = await openSocket(device.id);
    await connection.next();

    connection.send({ type: "pause", id: 1 });

    expect((await connection.closed).code).toBe(4001);
});
