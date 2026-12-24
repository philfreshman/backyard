import { env, exports } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { connectAuthenticated, registeredDevice } from "../support/device-socket";
import { sign } from "../support/sign";

const registry = () => env.LINKS.get(env.LINKS.idFromName("registry"));

async function deliverJobEvent(installationId: number, action = "in_progress") {
    const body = JSON.stringify({
        action,
        workflow_job: { id: 9001, run_id: 42, labels: ["backyard-42"] },
        repository: { id: 7, full_name: "octo/repo" },
        installation: { id: installationId },
    });
    return exports.default.fetch(
        new Request("https://worker.test/github/webhook", {
            method: "POST",
            headers: {
                "x-github-event": "workflow_job",
                "x-hub-signature-256": await sign("secret", body),
            },
            body,
        }),
    );
}

describe("routing workflow_job events", () => {
    it("forwards the job's progress to the linked device", async () => {
        const device = await registeredDevice();
        await registry().putLink({ installationId: 555, deviceId: device.id, ownerId: 1001 });
        const connection = await connectAuthenticated(device);

        expect((await deliverJobEvent(555)).status).toBe(202);

        expect(await connection.next()).toEqual({
            type: "job_status",
            action: "in_progress",
            runId: 42,
            jobId: 9001,
            runAttempt: 1,
            repository: "octo/repo",
        });
    });

    it("sends no job for a queued run that pick didn't approve", async () => {
        const device = await registeredDevice();
        await registry().putLink({ installationId: 556, deviceId: device.id, ownerId: 1001 });
        const connection = await connectAuthenticated(device);

        expect((await deliverJobEvent(556, "queued")).status).toBe(202);
        connection.send({ type: "ping" });

        expect(await connection.next()).toMatchObject({ type: "job_status", action: "queued" });
        expect(await connection.next()).toEqual({ type: "pong" });
    });

    it("accepts events for installations that aren't linked", async () => {
        expect((await deliverJobEvent(777)).status).toBe(202);
    });
});

describe("uninstalling the App", () => {
    it("removes the installation's link", async () => {
        await registry().putLink({ installationId: 600, deviceId: "device-1", ownerId: 1001 });
        const body = JSON.stringify({ action: "deleted", installation: { id: 600 } });

        const response = await exports.default.fetch(
            new Request("https://worker.test/github/webhook", {
                method: "POST",
                headers: {
                    "x-github-event": "installation",
                    "x-hub-signature-256": await sign("secret", body),
                },
                body,
            }),
        );

        expect(response.status).toBe(202);
        expect(await registry().getLink(600)).toBeUndefined();
    });
});
