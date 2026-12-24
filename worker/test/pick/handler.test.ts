import { describe, expect, it, vi } from "vitest";
import { InvalidTokenError } from "../../src/github/oidc";
import { handlePick, type PickDependencies } from "../../src/pick/handler";

const run = {
    id: 42,
    event: "push",
    actorId: 1001,
    triggeringActorId: 1001,
    triggeringActor: "octocat",
    repositoryId: 7,
    headRepositoryId: 7,
    attempt: 1,
    workflowFile: "ci.yml",
};

function setup(overrides: Partial<PickDependencies> = {}) {
    const device = {
        isOnline: vi.fn(async () => true),
        approveRun: vi.fn(async () => true),
        runRefused: vi.fn(async () => {}),
    };
    const deps: PickDependencies = {
        verifyToken: vi.fn(async () => ({ runId: 42, repository: "octo/repo", repositoryId: 7 })),
        fetchRun: vi.fn(async () => ({ installationId: 555, run })),
        getLink: vi.fn(async () => ({ installationId: 555, deviceId: "device-1", ownerId: 1001 })),
        device: vi.fn(() => device),
        moveOf: vi.fn(async () => undefined),
        inBackground: vi.fn(),
        ...overrides,
    };
    return { deps, device };
}

const request = (body: unknown = {}, token: string | null = "oidc-token") =>
    new Request("https://worker.test/pick", {
        method: "POST",
        headers: token ? { authorization: `Bearer ${token}` } : {},
        body: JSON.stringify(body),
    });

/** The answer, once the work behind it is done too. */
async function pick(deps: PickDependencies, body?: unknown, token?: string | null) {
    const response = await handlePick(request(body, token), deps);
    await Promise.all(vi.mocked(deps.inBackground).mock.calls.map(([work]) => work));
    return response;
}

describe("handlePick", () => {
    it("answers backyard-<run_id> for an approved run", async () => {
        const { deps } = setup();

        const response = await pick(deps);

        expect(response.status).toBe(200);
        expect(await response.json()).toEqual({ runner: "backyard-42" });
    });

    it("verifies the token, then looks up the run it names", async () => {
        const { deps } = setup();

        await pick(deps);

        expect(deps.verifyToken).toHaveBeenCalledWith("oidc-token");
        expect(deps.fetchRun).toHaveBeenCalledWith("octo/repo", 42);
        expect(deps.getLink).toHaveBeenCalledWith(555);
        expect(deps.device).toHaveBeenCalledWith("device-1");
    });

    it("records the approval with the image so the device can pre-pull it", async () => {
        const { deps, device } = setup();

        await pick(deps, { image: "ghcr.io/catthehacker/ubuntu:act-24.04" });

        expect(device.approveRun).toHaveBeenCalledWith({
            runId: 42,
            repository: "octo/repo",
            triggeringActor: "octocat",
            image: "ghcr.io/catthehacker/ubuntu:act-24.04",
        });
    });

    it("approves without an image when none is given", async () => {
        const { deps, device } = setup();

        await pick(deps);

        expect(device.approveRun).toHaveBeenCalledWith({
            runId: 42,
            repository: "octo/repo",
            triggeringActor: "octocat",
        });
    });

    it("doesn't record anything for a refused run", async () => {
        const { deps, device } = setup();
        device.isOnline.mockResolvedValue(false);

        expect(await (await pick(deps)).json()).toEqual({
            runner: "ubuntu-latest",
            reason: "device_offline",
        });
        expect(device.approveRun).not.toHaveBeenCalled();
    });

    it("falls back while the device takes no new runs, and tells it", async () => {
        const { deps, device } = setup();
        device.approveRun.mockResolvedValue(false);

        expect(await (await pick(deps)).json()).toEqual({
            runner: "ubuntu-latest",
            reason: "device_paused",
        });
        expect(device.runRefused).toHaveBeenCalledWith({
            runId: 42,
            runAttempt: 1,
            repository: "octo/repo",
            workflowFile: "ci.yml",
            reason: "device_paused",
        });
    });

    it("tells a device that is offline too, so that the user finds out later", async () => {
        const { deps, device } = setup();
        device.isOnline.mockResolvedValue(false);

        await pick(deps);

        expect(device.runRefused).toHaveBeenCalledWith({
            runId: 42,
            runAttempt: 1,
            repository: "octo/repo",
            workflowFile: "ci.yml",
            reason: "device_offline",
        });
    });

    it.each([
        ["actor_not_owner", { actorId: 2002 }],
        ["triggering_actor_not_owner", { triggeringActorId: 2002 }],
    ])("says of someone else's run only which one it is: %s", async (reason, change) => {
        const { deps, device } = setup({
            fetchRun: vi.fn(async () => ({ installationId: 555, run: { ...run, ...change } })),
        });

        await pick(deps);

        expect(device.runRefused).toHaveBeenCalledWith({
            runId: 42,
            runAttempt: 1,
            repository: "octo/repo",
            reason,
        });
    });

    it("doesn't pass on the file name of a run from a fork, which a stranger may have chosen", async () => {
        const forked = { ...run, event: "pull_request", headRepositoryId: 9999 };
        const { deps, device } = setup({
            fetchRun: vi.fn(async () => ({ installationId: 555, run: forked })),
        });

        await pick(deps);

        expect(device.runRefused).toHaveBeenCalledWith({
            runId: 42,
            runAttempt: 1,
            repository: "octo/repo",
            reason: "fork_pull_request",
        });
    });

    describe("a run that the worker moved to GitHub", () => {
        const moved = (attempt: number) =>
            setup({
                fetchRun: vi.fn(async () => ({
                    installationId: 555,
                    run: { ...run, attempt, triggeringActorId: 3003 },
                })),
                moveOf: vi.fn(async () => ({ fromAttempt: 1, reason: "device_lost" }) as const),
            });

        it("isn't called someone else's, although the App started it again", async () => {
            const { deps, device } = moved(2);

            expect(await (await pick(deps)).json()).toMatchObject({
                reason: "triggering_actor_not_owner",
            });

            expect(deps.moveOf).toHaveBeenCalledWith(42);
            expect(device.runRefused).toHaveBeenCalledWith({
                runId: 42,
                runAttempt: 2,
                repository: "octo/repo",
                workflowFile: "ci.yml",
                reason: "device_lost",
                movedFrom: 1,
            });
        });

        it("is someone else's once somebody starts it yet again", async () => {
            const { deps, device } = moved(3);

            await pick(deps);

            expect(device.runRefused).toHaveBeenCalledWith({
                runId: 42,
                runAttempt: 3,
                repository: "octo/repo",
                reason: "triggering_actor_not_owner",
            });
        });
    });

    it("tells the device about an image name that can't be used", async () => {
        const { deps, device } = setup();

        await pick(deps, { image: "ubuntu; rm -rf /" });

        expect(device.approveRun).not.toHaveBeenCalled();
        expect(device.runRefused).toHaveBeenCalledWith(
            expect.objectContaining({ reason: "invalid_request" }),
        );
    });

    it("doesn't tell the device about a run that isn't the one its token names", async () => {
        const { deps, device } = setup({
            fetchRun: vi.fn(async () => ({
                installationId: 555,
                run: { ...run, repositoryId: 8 },
            })),
        });

        expect(await (await pick(deps)).json()).toMatchObject({ reason: "run_mismatch" });
        expect(device.runRefused).not.toHaveBeenCalled();
    });

    it("answers the same when the device can't be told", async () => {
        const { deps, device } = setup({
            fetchRun: vi.fn(async () => ({ installationId: 555, run: { ...run, actorId: 2002 } })),
        });
        device.runRefused.mockRejectedValue(new Error("device session is gone"));

        expect(await (await pick(deps)).json()).toEqual({
            runner: "ubuntu-latest",
            reason: "actor_not_owner",
        });
    });

    it("doesn't wait until the device was told", async () => {
        const { deps, device } = setup();
        device.isOnline.mockResolvedValue(false);
        device.runRefused.mockReturnValue(new Promise(() => {}));

        const response = await handlePick(request(), deps);

        expect(await response.json()).toEqual({
            runner: "ubuntu-latest",
            reason: "device_offline",
        });
        expect(deps.inBackground).toHaveBeenCalledOnce();
    });

    it("falls back when the installation isn't linked", async () => {
        const { deps } = setup({ getLink: vi.fn(async () => undefined) });

        expect(await (await pick(deps)).json()).toEqual({
            runner: "ubuntu-latest",
            reason: "not_linked",
        });
    });

    it("falls back without a token", async () => {
        const { deps } = setup();

        expect(await (await pick(deps, {}, null)).json()).toEqual({
            runner: "ubuntu-latest",
            reason: "missing_token",
        });
    });

    it("falls back for an invalid token", async () => {
        const { deps } = setup({
            verifyToken: vi.fn(async () => {
                throw new InvalidTokenError("expired");
            }),
        });

        expect(await (await pick(deps)).json()).toEqual({
            runner: "ubuntu-latest",
            reason: "invalid_token",
        });
    });

    it.each([
        ["a malformed body", "{"],
        ["an image that isn't a string", { image: 42 }],
        ["an image with whitespace", { image: "ubuntu; rm -rf /" }],
    ])("falls back for %s", async (_case, body) => {
        const { deps } = setup();

        expect(await (await pick(deps, body)).json()).toEqual({
            runner: "ubuntu-latest",
            reason: "invalid_request",
        });
    });

    it("falls back on any unexpected error", async () => {
        const { deps } = setup({
            fetchRun: vi.fn(async () => {
                throw new Error("GitHub is down");
            }),
        });

        const response = await pick(deps);

        expect(response.status).toBe(200);
        expect(await response.json()).toEqual({ runner: "ubuntu-latest", reason: "error" });
    });
});
