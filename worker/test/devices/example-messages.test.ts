import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
    type DeviceMessage,
    parseDeviceMessage,
    type RunApproval,
    type WorkerMessage,
} from "../../src/devices/protocol";
import { parseWorkflowJobEvent } from "../../src/github/workflow-job";
import { dispatchJobEvent } from "../../src/jobs/dispatch";
import {
    answerChallenge,
    connectAuthenticated,
    deviceSession,
    type Message,
    openSocket,
    registeredDevice,
} from "../support/device-socket";
import { mockGlobalFetch } from "../support/global-fetch";
import examples from "./example-messages.json";

/** By what is special about each. */
type Examples = Record<string, object>;
type Connection = Awaited<ReturnType<typeof openSocket>>;

// A type without an example doesn't pass the type check.
const FROM_DEVICE: Record<DeviceMessage["type"], Examples> = examples.deviceToWorker;
const TO_DEVICE: Record<WorkerMessage["type"], Examples> = examples.workerToDevice;

const WHAT_TO_DO =
    "The worker and example-messages.json disagree. If the message should change, change its example, " +
    "and then the app's test in desktop/core/tests/example_messages.rs. Older versions of the app stay in use";

const REPOSITORY = "octo/repo";
const RUN = { runId: 42, repository: REPOSITORY };
const JOB_ID = 9001;
const STARTED = "2026-12-24T10:00:00Z";
const ENDED = "2026-12-24T10:01:30Z";
/** How some of GitHub's services write "no time". */
const NO_TIME = "0001-01-01T00:00:00Z";

/** How JSON writes one. The app can't read it. */
const HALF_CHARACTER = /\\ud[89a-f]/;

const DETAILS = {
    name: "test (22)",
    workflow_name: "CI",
    head_branch: "main",
    head_sha: "0123456789abcdef0123456789abcdef01234567",
};
const TAKEN = { runner_name: "backyard-42-9001", started_at: STARTED };

async function onlineDevice() {
    const device = await registeredDevice();
    const connection = await connectAuthenticated(device);
    return { id: device.id, connection, session: deviceSession(device.id) };
}

/** The next message of this type. What comes before it doesn't matter here. */
async function next(connection: Connection, type: WorkerMessage["type"]): Promise<Message> {
    const message = await connection.next();
    return message.type === type ? message : next(connection, type);
}

/** Gives a value that is different each time the one of the example. */
function withFixed(message: Message, field: string, value: unknown): Message {
    expect(message[field]).toEqual(expect.any(Object(value).constructor));
    return { ...message, [field]: value };
}

/** Handles GitHub's webhook for the job as the worker does. */
async function webhook(deviceId: string, action: string, job: object = {}) {
    const event = parseWorkflowJobEvent("workflow_job", {
        action,
        workflow_job: { id: JOB_ID, run_id: RUN.runId, labels: ["backyard-42"], ...job },
        repository: { id: 7, full_name: REPOSITORY },
        installation: { id: 555 },
    });
    if (!event) throw new Error("the worker ignores this webhook");
    await dispatchJobEvent(event, {
        getLink: async () => ({ installationId: 555, deviceId, ownerId: 1001 }),
        device: deviceSession,
        createJitConfig: async () => ({ runnerId: 23, jitConfig: "a credential for one job" }),
        deleteRunner: vi.fn(),
        recoverRun: vi.fn(),
    });
}

async function prepare(approval: Partial<RunApproval> = {}) {
    const { connection, session } = await onlineDevice();
    await session.approveRun({ ...RUN, ...approval });
    return next(connection, "prepare");
}

async function job(fields?: object, approval: Partial<RunApproval> = {}) {
    const { id, connection, session } = await onlineDevice();
    await session.approveRun({ ...RUN, ...approval });
    await webhook(id, "queued", fields);
    return next(connection, "job");
}

async function jobStatus(action: string, fields?: object) {
    const { id, connection } = await onlineDevice();
    await webhook(id, action, fields);
    return next(connection, "job_status");
}

const trackJob = (deviceId: string) =>
    deviceSession(deviceId).trackJob({ ...RUN, jobId: JOB_ID, runAttempt: 1, installationId: 555 });

async function resultOfOwnJob(fields: object) {
    const { id, connection } = await onlineDevice();
    await trackJob(id);
    await webhook(id, "completed", fields);
    return next(connection, "job_status");
}

async function resultThatWaited(fields: object) {
    const device = await registeredDevice();
    await trackJob(device.id);
    await webhook(device.id, "completed", fields);
    return next(await connectAuthenticated(device), "job_status");
}

async function refusal(run: Parameters<ReturnType<typeof deviceSession>["runRefused"]>[0]) {
    const { connection, session } = await onlineDevice();
    await session.runRefused(run);
    return withFixed(await next(connection, "run_refused"), "refusedAt", Date.parse(STARTED));
}

async function pauseState(pause: { id: number; onlyIfIdle: boolean }, openRuns: number[]) {
    const { connection, session } = await onlineDevice();
    for (const runId of openRuns) await session.approveRun({ ...RUN, runId });
    connection.send({ type: "pause", ...pause });
    return next(connection, "pause_state");
}

/** What really arrives at a device, for each example. */
const SENT_BY_WORKER: Record<WorkerMessage["type"], () => Promise<Examples>> = {
    challenge: async () => {
        const connection = await openSocket((await registeredDevice()).id);
        const challenge = await next(connection, "challenge");
        return { "after connecting": withFixed(challenge, "nonce", "a random text") };
    },
    ready: async () => {
        const device = await registeredDevice();
        const connection = await openSocket(device.id);
        await answerChallenge(connection, device);
        return { "with what this worker can do": await next(connection, "ready") };
    },
    pong: async () => {
        const { connection } = await onlineDevice();
        connection.send({ type: "ping" });
        return { "the answer to a heartbeat": await next(connection, "pong") };
    },
    prepare: async () => ({
        "with an image": await prepare({ triggeringActor: "octocat", image: "node:22" }),
        "without an image": await prepare(),
    }),
    run_refused: async () => ({
        "the owner's run, moved from the device": await refusal({
            ...RUN,
            runAttempt: 2,
            workflowFile: "ci.yml",
            reason: "device_lost",
            movedFrom: 1,
        }),
        "someone else's run": await refusal({
            ...RUN,
            runId: 43,
            runAttempt: 1,
            reason: "actor_not_owner",
        }),
    }),
    job: async () => ({
        "with everything": await job(
            { ...DETAILS, run_attempt: 2 },
            { triggeringActor: "octocat", image: "node:22" },
        ),
        "with only what every job has": await job(),
        "with a name cut in the middle of an emoji": await job({
            name: `${"x".repeat(254)}🚀 and more`,
        }),
    }),
    job_status: async () => ({
        queued: await jobStatus("queued"),
        "in progress": await jobStatus("in_progress", { ...TAKEN, name: DETAILS.name }),
        "completed, with everything": await resultOfOwnJob({
            ...DETAILS,
            ...TAKEN,
            run_attempt: 2,
            conclusion: "failure",
            completed_at: ENDED,
        }),
        "completed, with a date before 1970 from GitHub": await jobStatus("completed", {
            ...TAKEN,
            conclusion: "cancelled",
            started_at: NO_TIME,
            completed_at: ENDED,
        }),
        "a result that waited for the device": await resultThatWaited({
            ...DETAILS,
            ...TAKEN,
            conclusion: "success",
            completed_at: ENDED,
        }),
    }),
    pause_state: async () => ({
        paused: await pauseState({ id: 1, onlyIfIdle: false }, []),
        "not paused": await pauseState({ id: 2, onlyIfIdle: true }, [42, 43]),
    }),
};

beforeEach(() => {
    // A run that can't be looked up counts as open. The worker logs that it couldn't.
    mockGlobalFetch(async () => new Response("unavailable", { status: 503 }));
    vi.spyOn(console, "error").mockImplementation(() => {});
});

afterEach(() => {
    vi.restoreAllMocks();
});

/** The app's tests read the same file (`desktop/core/tests/example_messages.rs`). */
describe("the example messages that app and worker share", () => {
    const written = Object.entries(FROM_DEVICE).flatMap(([type, cases]) =>
        Object.entries(cases).map(([name, message]) => ({ type, name, message })),
    );

    it.each(written)("has the worker understand $type from the app: $name", ({ message }) => {
        expect(parseDeviceMessage(JSON.stringify(message)), WHAT_TO_DO).toEqual(message);
    });

    it.each(Object.entries(SENT_BY_WORKER))(
        "has what the worker sends as %s",
        async (type, send) => {
            const sent = await send();

            // First, because the test runner can't print the difference with half a character in it.
            expect(JSON.stringify(sent), "The app can't read half a character").not.toMatch(
                HALF_CHARACTER,
            );
            expect(sent, WHAT_TO_DO).toEqual(TO_DEVICE[type as WorkerMessage["type"]]);
        },
    );

    it("has at least one example of each type, and no type that nobody sends", () => {
        expect(Object.keys(TO_DEVICE).sort()).toEqual(Object.keys(SENT_BY_WORKER).sort());
        for (const cases of [...Object.values(FROM_DEVICE), ...Object.values(TO_DEVICE)]) {
            expect(Object.keys(cases)).not.toEqual([]);
        }
    });
});
