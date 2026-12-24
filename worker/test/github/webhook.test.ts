import { describe, expect, it, vi } from "vitest";
import { handleWebhook } from "../../src/github/webhook";
import { sign } from "../support/sign";

const secret = "webhook-secret";

const jobPayload = JSON.stringify({
    action: "queued",
    workflow_job: { id: 9001, run_id: 42, labels: ["backyard-42"] },
    repository: { id: 7, full_name: "octo/repo" },
    installation: { id: 555 },
});

async function delivery(body: string, options: { event?: string; signature?: string | null } = {}) {
    const headers = new Headers({ "x-github-event": options.event ?? "workflow_job" });
    const signature =
        options.signature === undefined ? await sign(secret, body) : options.signature;
    if (signature !== null) headers.set("x-hub-signature-256", signature);
    return new Request("https://worker.test/github/webhook", { method: "POST", headers, body });
}

const setup = () => {
    const routeJob = vi.fn(async () => {});
    const onUninstall = vi.fn(async () => {});
    return {
        routeJob,
        onUninstall,
        handle: (request: Request) => handleWebhook(request, { secret, routeJob, onUninstall }),
    };
};

const installationPayload = (action: string) =>
    JSON.stringify({ action, installation: { id: 555, account: { login: "octo" } } });

describe("handleWebhook", () => {
    it("routes a signed backyard job event and accepts it", async () => {
        const { routeJob, handle } = setup();

        const response = await handle(await delivery(jobPayload));

        expect(response.status).toBe(202);
        expect(routeJob).toHaveBeenCalledWith(
            expect.objectContaining({ action: "queued", runId: 42, installationId: 555 }),
        );
    });

    it("rejects an unsigned delivery without routing it", async () => {
        const { routeJob, handle } = setup();

        const response = await handle(await delivery(jobPayload, { signature: null }));

        expect(response.status).toBe(401);
        expect(routeJob).not.toHaveBeenCalled();
    });

    it("rejects a delivery with an invalid signature without routing it", async () => {
        const { routeJob, handle } = setup();

        const response = await handle(
            await delivery(jobPayload, { signature: await sign("wrong", jobPayload) }),
        );

        expect(response.status).toBe(401);
        expect(routeJob).not.toHaveBeenCalled();
    });

    it("acknowledges but ignores events that are not backyard jobs", async () => {
        const { routeJob, handle } = setup();

        const response = await handle(await delivery('{"zen":"hi"}', { event: "ping" }));

        expect(response.status).toBe(204);
        expect(routeJob).not.toHaveBeenCalled();
    });

    it("rejects a signed body that is not JSON", async () => {
        const { handle } = setup();

        const response = await handle(await delivery("not json"));

        expect(response.status).toBe(400);
    });

    it("rejects a signed workflow_job payload with missing fields", async () => {
        const { handle } = setup();

        const response = await handle(
            await delivery(
                JSON.stringify({ action: "queued", workflow_job: { labels: ["backyard-1"] } }),
            ),
        );

        expect(response.status).toBe(400);
    });

    it("removes the link when the App is uninstalled", async () => {
        const { onUninstall, handle } = setup();

        const response = await handle(
            await delivery(installationPayload("deleted"), { event: "installation" }),
        );

        expect(response.status).toBe(202);
        expect(onUninstall).toHaveBeenCalledWith(555);
    });

    it.each(["created", "suspend", "new_permissions_accepted"])(
        "ignores installation %s events",
        async (action) => {
            const { onUninstall, handle } = setup();

            const response = await handle(
                await delivery(installationPayload(action), { event: "installation" }),
            );

            expect(response.status).toBe(204);
            expect(onUninstall).not.toHaveBeenCalled();
        },
    );

    it("rejects an uninstall without an installation ID", async () => {
        const { onUninstall, handle } = setup();

        const response = await handle(
            await delivery('{"action":"deleted","installation":{}}', { event: "installation" }),
        );

        expect(response.status).toBe(400);
        expect(onUninstall).not.toHaveBeenCalled();
    });
});
