/**
 * End-to-end: the whole worker (routes, Durable Objects, GitHub client) against a fake GitHub
 * and a fake device, for the scenarios of the sample repository (docs/e2e.md). Only GitHub's
 * HTTP API and the desktop app are stand-ins; everything in between is the code that ships.
 */

import { runDurableObjectAlarm } from "cloudflare:test";
import { env, exports } from "cloudflare:workers";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { OFFLINE_GRACE_MS } from "../src/jobs/active-jobs";
import { connectAuthenticated, deviceSession, registeredDevice } from "./support/device-socket";
import { mockGlobalFetch } from "./support/global-fetch";
import { createRsaKey, type RsaKey } from "./support/rsa";
import { sign } from "./support/sign";

const REPOSITORY = "octo/backyard-test";
const REPOSITORY_ID = 7001;
const INSTALLATION_ID = 555;
const OWNER = { id: 1001, login: "octo" };
const ABOUT_THE_JOB = { name: "test", workflow: "CI", branch: "main", commit: "0123abc" };
const STRANGER = { id: 2002, login: "mallory" };

interface FakeRun {
    id: number;
    run_attempt: number;
    event: string;
    path: string;
    status: string;
    actor: { id: number; login: string };
    triggering_actor: { id: number; login: string };
    repository: { id: number };
    head_repository: { id: number } | null;
}

/** GitHub's API and OIDC keys, as far as the worker uses them. Records writes to the repository. */
class FakeGitHub {
    readonly runs = new Map<number, FakeRun>();
    readonly writes: string[] = [];
    private nextRunner = 900;

    constructor(private readonly oidcKey: RsaKey) {}

    run(id: number, overrides: Partial<FakeRun> = {}): FakeRun {
        const run: FakeRun = {
            id,
            run_attempt: 1,
            event: "push",
            path: ".github/workflows/ci.yml",
            status: "in_progress",
            actor: OWNER,
            triggering_actor: OWNER,
            repository: { id: REPOSITORY_ID },
            head_repository: { id: REPOSITORY_ID },
            ...overrides,
        };
        this.runs.set(id, run);
        return run;
    }

    async handle(request: Request): Promise<Response> {
        const url = new URL(request.url);
        if (url.href === "https://token.actions.githubusercontent.com/.well-known/jwks") {
            return Response.json({ keys: [this.oidcKey.jwk] });
        }
        if (url.origin !== "https://api.github.com") throw new Error(`unexpected fetch ${url}`);
        const route = `${request.method} ${url.pathname}`;
        if (request.method !== "GET" && url.pathname.startsWith("/repos/")) this.writes.push(route);

        if (route === `GET /repos/${REPOSITORY}/installation`) {
            return Response.json({ id: INSTALLATION_ID });
        }
        if (route === `POST /app/installations/${INSTALLATION_ID}/access_tokens`) {
            return Response.json({ token: "ghs_installation" }, { status: 201 });
        }
        const run = url.pathname.match(/^\/repos\/[^/]+\/[^/]+\/actions\/runs\/(\d+)(\/\w+)?$/);
        if (run && request.method === "GET") {
            const found = this.runs.get(Number(run[1]));
            return found ? Response.json(found) : new Response("not found", { status: 404 });
        }
        if (run?.[2] === "/cancel") return new Response(null, { status: 202 });
        if (run?.[2] === "/rerun") return new Response(null, { status: 201 });
        if (route === `POST /repos/${REPOSITORY}/actions/runners/generate-jitconfig`) {
            const id = this.nextRunner++;
            return Response.json(
                { runner: { id }, encoded_jit_config: `jit-config-${id}` },
                { status: 201 },
            );
        }
        if (route.startsWith(`DELETE /repos/${REPOSITORY}/actions/runners/`)) {
            return new Response(null, { status: 204 });
        }
        throw new Error(`unexpected GitHub call ${route}`);
    }
}

let oidcKey: RsaKey;
let github: FakeGitHub;

beforeEach(async () => {
    oidcKey ??= await createRsaKey("actions-key");
    github = new FakeGitHub(oidcKey);
    mockGlobalFetch((input, init) => github.handle(new Request(input, init)));
});

afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
});

/** A device that linked the sample repository's installation, as after the link flow. */
async function linkedDevice() {
    const device = await registeredDevice();
    await env.LINKS.get(env.LINKS.idFromName("registry")).putLink({
        installationId: INSTALLATION_ID,
        deviceId: device.id,
        ownerId: OWNER.id,
    });
    return device;
}

/** What the `pick` job of run `runId` gets back from the worker. */
async function pick(runId: number, body: Record<string, unknown> = {}) {
    const now = Math.floor(Date.now() / 1000);
    const token = await oidcKey.sign({
        iss: "https://token.actions.githubusercontent.com",
        aud: "backyard-ci",
        iat: now,
        nbf: now,
        exp: now + 300,
        run_id: String(runId),
        repository: REPOSITORY,
        repository_id: String(REPOSITORY_ID),
    });
    const response = await exports.default.fetch(
        new Request("https://worker.test/pick", {
            method: "POST",
            headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
            body: JSON.stringify(body),
        }),
    );
    return (await response.json()) as { runner: string; reason?: string };
}

/** GitHub delivering a `workflow_job` webhook. */
async function jobEvent(
    action: "queued" | "in_progress" | "completed",
    job: { id: number; runId: number; labels: string[]; conclusion?: string },
) {
    const body = JSON.stringify({
        action,
        workflow_job: {
            id: job.id,
            run_id: job.runId,
            run_attempt: 1,
            labels: job.labels,
            conclusion: job.conclusion ?? null,
            name: "test",
            workflow_name: "CI",
            head_branch: "main",
            head_sha: "0123abc",
        },
        repository: { id: REPOSITORY_ID, full_name: REPOSITORY },
        installation: { id: INSTALLATION_ID },
    });
    const response = await exports.default.fetch(
        new Request("https://worker.test/github/webhook", {
            method: "POST",
            headers: {
                "x-github-event": "workflow_job",
                "x-hub-signature-256": await sign("secret", body),
                "content-type": "application/json",
            },
            body,
        }),
    );
    expect(response.ok).toBe(true);
}

const recovery = (runId: number) => env.RUNS.get(env.RUNS.idFromName(String(runId)));

/** Lets the run's RunRecovery work through its steps, as its alarms would. */
async function recoverRun(runId: number) {
    for (let step = 0; step < 3; step++) await runDurableObjectAlarm(recovery(runId));
}

const runWrites = (runId: number) =>
    github.writes.filter((write) => write.includes(`/actions/runs/${runId}/`));

describe("end to end", () => {
    it("runs the owner's push on the owner's device", async () => {
        const device = await linkedDevice();
        const connection = await connectAuthenticated(device);
        github.run(101);

        const picked = await pick(101, { image: "node:22" });
        const prepare = await connection.next();
        await jobEvent("queued", { id: 1011, runId: 101, labels: ["backyard-101"] });
        const statusQueued = await connection.next();
        const job = await connection.next();

        expect(picked).toEqual({ runner: "backyard-101" });
        expect(prepare).toMatchObject({
            type: "prepare",
            runId: 101,
            repository: REPOSITORY,
            image: "node:22",
            triggeringActor: OWNER.login,
        });
        expect(statusQueued).toMatchObject({ type: "job_status", action: "queued", jobId: 1011 });
        expect(job).toEqual({
            type: "job",
            runId: 101,
            jobId: 1011,
            runAttempt: 1,
            ...ABOUT_THE_JOB,
            repository: REPOSITORY,
            triggeringActor: OWNER.login,
            labels: ["backyard-101"],
            image: "node:22",
            jitConfig: "jit-config-900",
        });

        await jobEvent("in_progress", { id: 1011, runId: 101, labels: ["backyard-101"] });
        connection.send({ type: "job_finished", runId: 101, jobId: 1011, outcome: "succeeded" });
        // GitHub's result, not the runner's exit code, says how the job ended.
        await jobEvent("completed", {
            id: 1011,
            runId: 101,
            labels: ["backyard-101"],
            conclusion: "failure",
        });
        expect(await connection.next()).toMatchObject({
            type: "job_status",
            action: "in_progress",
        });
        expect(await connection.next()).toEqual({
            type: "job_status",
            action: "completed",
            runId: 101,
            jobId: 1011,
            runAttempt: 1,
            ...ABOUT_THE_JOB,
            repository: REPOSITORY,
            conclusion: "failure",
            delivery: "job:1011",
        });

        expect(github.writes).toContain(
            `POST /repos/${REPOSITORY}/actions/runners/generate-jitconfig`,
        );
        expect(runWrites(101)).toEqual([]);
        expect(await recovery(101).pending()).toBeUndefined();
    });

    it("sends runs to ubuntu-latest while the device is offline, and tells it later", async () => {
        const device = await linkedDevice();
        github.run(102);

        expect(await pick(102)).toEqual({ runner: "ubuntu-latest", reason: "device_offline" });

        const connection = await connectAuthenticated(device);
        expect(await connection.next()).toMatchObject({
            type: "run_refused",
            runId: 102,
            workflowFile: "ci.yml",
            reason: "device_offline",
        });
    });

    it("sends new runs to ubuntu-latest while the device waits for its runs to end", async () => {
        const device = await linkedDevice();
        const connection = await connectAuthenticated(device);
        const approved = github.run(112);
        await pick(112);
        await connection.next();
        github.run(113);

        connection.send({ type: "pause", id: 1 });
        expect(await connection.next()).toMatchObject({ paused: true, openRuns: 1 });
        expect(await pick(113)).toEqual({ runner: "ubuntu-latest", reason: "device_paused" });
        expect(await connection.next()).toMatchObject({ type: "run_refused", runId: 113 });

        // The approved run still gets its machine.
        await jobEvent("queued", { id: 1121, runId: 112, labels: ["backyard-112"] });
        expect(await connection.next()).toMatchObject({ type: "job_status", jobId: 1121 });
        expect(await connection.next()).toMatchObject({ type: "job", jobId: 1121 });

        approved.status = "completed";
        connection.send({ type: "pause", id: 2 });
        expect(await connection.next()).toMatchObject({ openRuns: 0 });
    });

    it("sends runs to ubuntu-latest when someone else started or re-ran them", async () => {
        const device = await linkedDevice();
        await connectAuthenticated(device);
        github.run(103, { actor: STRANGER, triggering_actor: STRANGER });
        github.run(104, { triggering_actor: STRANGER });

        expect(await pick(103)).toEqual({ runner: "ubuntu-latest", reason: "actor_not_owner" });
        expect(await pick(104)).toEqual({
            runner: "ubuntu-latest",
            reason: "triggering_actor_not_owner",
        });
    });

    it("tells the device why a run went to GitHub, without naming who started it", async () => {
        const device = await linkedDevice();
        const connection = await connectAuthenticated(device);
        github.run(111, { actor: STRANGER, triggering_actor: STRANGER });

        await pick(111);

        expect(await connection.next()).toEqual({
            type: "run_refused",
            runId: 111,
            runAttempt: 1,
            repository: REPOSITORY,
            reason: "actor_not_owner",
            refusedAt: expect.any(Number),
            delivery: "run:111:1",
        });
    });

    it("sends pull requests from forks to ubuntu-latest", async () => {
        const device = await linkedDevice();
        await connectAuthenticated(device);
        github.run(105, { event: "pull_request", head_repository: { id: 9999 } });
        github.run(106, { event: "pull_request" });

        expect(await pick(105)).toEqual({ runner: "ubuntu-latest", reason: "fork_pull_request" });
        // A pull request from a branch of the repository itself is fine.
        expect(await pick(106)).toEqual({ runner: "backyard-106" });
    });

    it("cancels a run whose workflow forces a backyard label without pick", async () => {
        const device = await linkedDevice();
        const connection = await connectAuthenticated(device);

        await jobEvent("queued", { id: 1071, runId: 107, labels: ["backyard-107"] });
        await recoverRun(107);

        expect(runWrites(107)).toEqual([`POST /repos/${REPOSITORY}/actions/runs/107/cancel`]);
        expect(github.writes).not.toContain(
            `POST /repos/${REPOSITORY}/actions/runners/generate-jitconfig`,
        );
        expect(await connection.next()).toMatchObject({ type: "job_status", action: "queued" });
        connection.send({ type: "ping" });
        expect(await connection.next()).toEqual({ type: "pong" });
    });

    it("ignores a job that asks for another run's runner", async () => {
        const device = await linkedDevice();
        await connectAuthenticated(device);
        github.run(108);
        await pick(108);

        await jobEvent("queued", { id: 1091, runId: 109, labels: ["backyard-108"] });

        expect(github.writes).toEqual([]);
    });

    it("re-runs a run on GitHub when the device goes offline mid-job", async () => {
        const device = await linkedDevice();
        const connection = await connectAuthenticated(device);
        github.run(110);
        await pick(110);
        await jobEvent("queued", { id: 1101, runId: 110, labels: ["backyard-110"] });
        await jobEvent("in_progress", { id: 1101, runId: 110, labels: ["backyard-110"] });

        connection.socket.close(1000, "laptop lid closed");
        await connection.closed;
        await vi.waitFor(async () => expect(await deviceSession(device.id).isOnline()).toBe(false));
        vi.useFakeTimers({ toFake: ["Date"], now: Date.now() + OFFLINE_GRACE_MS + 1 });
        await runDurableObjectAlarm(deviceSession(device.id));
        await recoverRun(110);

        expect(runWrites(110)).toEqual([
            `POST /repos/${REPOSITORY}/actions/runs/110/cancel`,
            `POST /repos/${REPOSITORY}/actions/runs/110/rerun`,
        ]);
        // The re-run's `pick` comes from the App, not the owner, so it goes to ubuntu-latest.
        github.run(110, {
            run_attempt: 2,
            triggering_actor: { id: 3003, login: "backyard-ci[bot]" },
        });
        expect((await pick(110)).runner).toBe("ubuntu-latest");

        const back = await connectAuthenticated(device);
        expect(await back.next()).toMatchObject({
            type: "run_refused",
            runId: 110,
            runAttempt: 2,
            workflowFile: "ci.yml",
            reason: "device_lost",
            movedFrom: 1,
        });
    });
});
