import { beforeEach, describe, expect, it, vi } from "vitest";
import { GitHubApiError } from "../../src/github/app-client";
import { InstallerNotVerifiedError } from "../../src/github/oauth";
import {
    jobLogMessage,
    type LinkDependencies,
    linkMessage,
    repositoriesMessage,
    runJobsMessage,
    unlinkMessage,
    workflowsMessage,
} from "../../src/links/flow";
import { linkRoutes } from "../../src/links/routes";
import { StorageLinkStore } from "../../src/links/store";
import { createDevice } from "../support/device";
import { MemoryStorage } from "../support/memory-storage";

const NOW = 1_800_000_000_000;
/** The random value the desktop app put on the install URL. */
const STATE = "app-generated-state_123";
const RUN_JOB = { jobId: 7, name: "test", status: "completed", conclusion: "failure" };
const ADDRESS = "https://logs.blob.core.windows.net/job-logs.txt?sig=correct-horse";
const LOG = { address: ADDRESS, job: RUN_JOB, steps: [{ name: "Set up job" }] };
let deps: LinkDependencies;
let routes: ReturnType<typeof linkRoutes>;

beforeEach(() => {
    deps = {
        store: new StorageLinkStore(new MemoryStorage()),
        resolveInstaller: async (code) => {
            if (code !== "good-code") throw new InstallerNotVerifiedError("not your installation");
            return 1001;
        },
        listRepositories: async () => ["octo/one"],
        readWorkflows: async (_installationId, repository) =>
            repository === "octo/one"
                ? { defaultBranch: "trunk", files: [{ name: "ci.yml", text: "on: push" }] }
                : undefined,
        listRunJobs: async (_installationId, { repository }) =>
            repository === "octo/one" ? { jobs: [RUN_JOB], total: 1 } : undefined,
        jobLogAddress: async (_installationId, { repository }) =>
            repository === "octo/one" ? LOG : undefined,
        now: () => NOW,
    };
    routes = linkRoutes(deps);
});

const setup = (query: string) =>
    routes.setup(new Request(`https://worker.test/github/setup?${query}`));

const post = (handler: (request: Request) => Promise<Response>, body: unknown) =>
    handler(
        new Request("https://worker.test/links", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: typeof body === "string" ? body : JSON.stringify(body),
        }),
    );

async function nonceFromSetup(): Promise<string> {
    const response = await setup(
        `installation_id=555&code=good-code&setup_action=install&state=${STATE}`,
    );
    return new URL(response.headers.get("location") ?? "").searchParams.get("nonce") ?? "";
}

describe("GET /github/setup", () => {
    it("redirects to the desktop app with a one-time nonce", async () => {
        const response = await setup(
            `installation_id=555&code=good-code&setup_action=install&state=${STATE}`,
        );

        expect(response.status).toBe(302);
        const location = new URL(response.headers.get("location") ?? "");
        expect(location.protocol).toBe("backyard-ci:");
        expect(location.host).toBe("linked");
        expect(location.searchParams.get("installation_id")).toBe("555");
        expect(location.searchParams.get("nonce")).toMatch(/^[A-Za-z0-9_-]{43}$/);
    });

    it("hands the app back the state it started the install with", async () => {
        // Lets the app ignore deep links it didn't ask for, e.g. a setup URL an attacker sent the
        // user with the attacker's own code and installation.
        const response = await setup(`installation_id=555&code=good-code&state=${STATE}`);

        const location = new URL(response.headers.get("location") ?? "");
        expect(location.searchParams.get("state")).toBe(STATE);
    });

    it.each([
        ["missing", ""],
        ["empty", "&state="],
        ["too long", `&state=${"a".repeat(129)}`],
        ["not base64url", "&state=a%20b"],
    ])("rejects an install the app didn't start (state %s)", async (_case, state) => {
        const response = await setup(`installation_id=555&code=good-code${state}`);

        expect(response.status).toBe(400);
    });

    it("asks the user to authorize when GitHub sent no code", async () => {
        const response = await setup(`installation_id=555&setup_action=install&state=${STATE}`);

        expect(response.status).toBe(400);
        expect(await response.text()).toMatch(/authoriz/i);
    });

    it.each(["", "installation_id=abc&code=good-code", "installation_id=-1&code=good-code"])(
        "rejects a missing or invalid installation ID (%j)",
        async (query) => {
            expect((await setup(query)).status).toBe(400);
        },
    );

    it("refuses an installer who can't be verified", async () => {
        const response = await setup(`installation_id=555&code=bad-code&state=${STATE}`);

        expect(response.status).toBe(403);
    });
});

describe("POST /links/confirm", () => {
    it("links the installation and answers with the device ID", async () => {
        const device = await createDevice();
        const nonce = await nonceFromSetup();

        const response = await post(routes.confirm, {
            nonce,
            publicKey: device.publicKeyText,
            signature: await device.sign(linkMessage(nonce)),
        });

        expect(response.status).toBe(201);
        expect(await response.json()).toEqual({
            installationId: 555,
            deviceId: expect.any(String),
        });
    });

    it("answers 410 when the nonce is replayed", async () => {
        const device = await createDevice();
        const nonce = await nonceFromSetup();
        const body = {
            nonce,
            publicKey: device.publicKeyText,
            signature: await device.sign(linkMessage(nonce)),
        };
        await post(routes.confirm, body);

        expect((await post(routes.confirm, body)).status).toBe(410);
    });

    it.each([
        ["not JSON", "{"],
        ["missing fields", { nonce: "n" }],
        ["wrong types", { nonce: 1, publicKey: 2, signature: 3 }],
    ])("rejects a malformed body (%s)", async (_case, body) => {
        expect((await post(routes.confirm, body)).status).toBe(400);
    });
});

describe("POST /links/unlink", () => {
    it("removes the link", async () => {
        const device = await createDevice();
        const nonce = await nonceFromSetup();
        await post(routes.confirm, {
            nonce,
            publicKey: device.publicKeyText,
            signature: await device.sign(linkMessage(nonce)),
        });

        const response = await post(routes.unlink, {
            installationId: 555,
            publicKey: device.publicKeyText,
            timestamp: NOW,
            signature: await device.sign(unlinkMessage(555, NOW)),
        });

        expect(response.status).toBe(204);
        expect(await deps.store.getLink(555)).toBeUndefined();
    });

    it("rejects a malformed body", async () => {
        expect((await post(routes.unlink, { installationId: "555" })).status).toBe(400);
    });
});

describe("POST /links/repositories", () => {
    it("lists the linked installation's repositories", async () => {
        const device = await createDevice();
        const nonce = await nonceFromSetup();
        await post(routes.confirm, {
            nonce,
            publicKey: device.publicKeyText,
            signature: await device.sign(linkMessage(nonce)),
        });

        const response = await post(routes.repositories, {
            installationId: 555,
            publicKey: device.publicKeyText,
            timestamp: NOW,
            signature: await device.sign(repositoriesMessage(555, NOW)),
        });

        expect(response.status).toBe(200);
        expect(await response.json()).toEqual({ state: "linked", repositories: ["octo/one"] });
    });

    it("answers not_linked when the installation isn't linked", async () => {
        const device = await createDevice();

        const response = await post(routes.repositories, {
            installationId: 555,
            publicKey: device.publicKeyText,
            timestamp: NOW,
            signature: await device.sign(repositoriesMessage(555, NOW)),
        });

        expect(response.status).toBe(200);
        expect(await response.json()).toEqual({ state: "not_linked" });
    });

    it("rejects a malformed body", async () => {
        expect((await post(routes.repositories, { installationId: 555 })).status).toBe(400);
    });
});

type Device = Awaited<ReturnType<typeof createDevice>>;

/** A device that installation 555 is linked to. */
async function linkedDevice(): Promise<Device> {
    const device = await createDevice();
    const nonce = await nonceFromSetup();
    await post(routes.confirm, {
        nonce,
        publicKey: device.publicKeyText,
        signature: await device.sign(linkMessage(nonce)),
    });
    return device;
}

describe("POST /links/workflows", () => {
    const signedRequest = async (device: Device, repository = "octo/one", timestamp = NOW) => ({
        installationId: 555,
        repository,
        publicKey: device.publicKeyText,
        timestamp,
        signature: await device.sign(workflowsMessage(555, repository, timestamp)),
    });

    it("passes on the workflow files of a linked repository", async () => {
        const response = await post(routes.workflows, await signedRequest(await linkedDevice()));

        expect(response.status).toBe(200);
        expect(await response.json()).toEqual({
            state: "linked",
            defaultBranch: "trunk",
            files: [{ name: "ci.yml", text: "on: push" }],
        });
    });

    it("stores nothing", async () => {
        const storage = new MemoryStorage();
        deps.store = new StorageLinkStore(storage);
        const device = await linkedDevice();
        const before = [...storage.entries.keys()];

        await post(routes.workflows, await signedRequest(device));

        expect([...storage.entries.keys()]).toEqual(before);
    });

    it("says when the App has no access to the repository", async () => {
        const response = await post(
            routes.workflows,
            await signedRequest(await linkedDevice(), "octo/other"),
        );

        expect(response.status).toBe(200);
        expect(await response.json()).toEqual({ state: "no_access" });
    });

    describe("without asking GitHub", () => {
        beforeEach(() => {
            deps.readWorkflows = async () => {
                throw new Error("must not be called");
            };
        });

        it("answers linked_elsewhere to any other device", async () => {
            await linkedDevice();

            const response = await post(
                routes.workflows,
                await signedRequest(await createDevice()),
            );

            expect(response.status).toBe(200);
            expect(await response.json()).toEqual({ state: "linked_elsewhere" });
        });

        it("answers not_linked when the installation isn't linked", async () => {
            const response = await post(
                routes.workflows,
                await signedRequest(await createDevice()),
            );

            expect(await response.json()).toEqual({ state: "not_linked" });
        });

        it("refuses a signature for another repository", async () => {
            const request = await signedRequest(await linkedDevice(), "octo/one");

            const response = await post(routes.workflows, { ...request, repository: "octo/two" });

            expect(response.status).toBe(401);
        });

        it("refuses a stale request", async () => {
            const request = await signedRequest(await linkedDevice(), "octo/one", NOW - 6 * 60_000);

            expect((await post(routes.workflows, request)).status).toBe(401);
        });

        it.each([
            undefined,
            "",
            "one",
            "octo/one/two",
            "../..",
            "./one",
            "octo/.",
            "octo/one?ref=x",
        ])("rejects %j as a repository", async (repository) => {
            const request = { ...(await signedRequest(await linkedDevice())), repository };

            expect((await post(routes.workflows, request)).status).toBe(400);
        });
    });

    it("answers 502 when GitHub fails, without its answer", async () => {
        const log = vi.spyOn(console, "error").mockImplementation(() => {});
        deps.readWorkflows = async () => {
            throw new GitHubApiError("GET", "/repos/octo/one/contents/.github/workflows", 503);
        };

        const response = await post(routes.workflows, await signedRequest(await linkedDevice()));

        expect(response.status).toBe(502);
        expect(await response.text()).toMatch(/GitHub/);
        expect(log).toHaveBeenCalledOnce();
        log.mockRestore();
    });
});

const RUN = { repository: "octo/one", runId: 42, attempt: 2 };
const JOB = { repository: "octo/one", jobId: 7 };

describe.each([
    {
        path: "/links/run-jobs",
        handler: () => routes.runJobs,
        subject: RUN as { repository: string },
        message: (repository: string, timestamp: number) =>
            runJobsMessage(555, { ...RUN, repository }, timestamp),
        answer: { state: "linked", jobs: [RUN_JOB], total: 1 },
        otherSubject: { runId: 43 },
        breakGitHub: (error: () => never) => {
            deps.listRunJobs = async () => error();
        },
    },
    {
        path: "/links/job-log",
        handler: () => routes.jobLog,
        subject: JOB as { repository: string },
        message: (repository: string, timestamp: number) =>
            jobLogMessage(555, { ...JOB, repository }, timestamp),
        answer: { state: "linked", ...LOG },
        otherSubject: { jobId: 8 },
        breakGitHub: (error: () => never) => {
            deps.jobLogAddress = async () => error();
        },
    },
])("POST $path", ({ handler, subject, message, answer, otherSubject, breakGitHub }) => {
    const signedRequest = async (device: Device, repository = "octo/one", timestamp = NOW) => ({
        ...subject,
        repository,
        installationId: 555,
        publicKey: device.publicKeyText,
        timestamp,
        signature: await device.sign(message(repository, timestamp)),
    });
    const ask = async (body: unknown) => post(handler(), body);

    it("answers the linked device", async () => {
        const response = await ask(await signedRequest(await linkedDevice()));

        expect(response.status).toBe(200);
        expect(await response.json()).toEqual(answer);
    });

    it("stores nothing", async () => {
        const storage = new MemoryStorage();
        deps.store = new StorageLinkStore(storage);
        const device = await linkedDevice();
        const before = structuredClone([...storage.entries]);

        await ask(await signedRequest(device));

        expect([...storage.entries]).toEqual(before);
    });

    it("says when the App has no access to the repository", async () => {
        const response = await ask(await signedRequest(await linkedDevice(), "octo/other"));

        expect(await response.json()).toEqual({ state: "no_access" });
    });

    describe("without asking GitHub", () => {
        beforeEach(() => {
            breakGitHub(() => {
                throw new Error("must not be called");
            });
        });

        it.each(["octo/one", "octo/unknown"])(
            "tells any other device the same about %s",
            async (repository) => {
                await linkedDevice();

                const response = await ask(await signedRequest(await createDevice(), repository));

                expect(response.status).toBe(200);
                expect(await response.json()).toEqual({ state: "linked_elsewhere" });
            },
        );

        it("answers not_linked when the installation isn't linked", async () => {
            const response = await ask(await signedRequest(await createDevice()));

            expect(await response.json()).toEqual({ state: "not_linked" });
        });

        it("refuses a signature for something else", async () => {
            const request = await signedRequest(await linkedDevice());

            expect((await ask({ ...request, ...otherSubject })).status).toBe(401);
            expect((await ask({ ...request, repository: "octo/two" })).status).toBe(401);
        });

        it("refuses a stale request", async () => {
            const request = await signedRequest(await linkedDevice(), "octo/one", NOW - 6 * 60_000);

            expect((await ask(request)).status).toBe(401);
        });

        it("rejects what isn't a repository or an ID", async () => {
            const request = await signedRequest(await linkedDevice());

            for (const repository of [undefined, "", "one", "../..", "octo/one?ref=x"]) {
                expect((await ask({ ...request, repository })).status).toBe(400);
            }
            for (const id of [0, -1, 1.5, "7/logs", null]) {
                const ids = { runId: id, jobId: id };
                expect((await ask({ ...request, ...ids })).status).toBe(400);
            }
        });
    });

    it("answers 502 when GitHub fails, without its answer", async () => {
        const log = vi.spyOn(console, "error").mockImplementation(() => {});
        breakGitHub(() => {
            throw new GitHubApiError("GET", "/repos/octo/one/actions", 503);
        });

        const response = await ask(await signedRequest(await linkedDevice()));

        expect(response.status).toBe(502);
        expect(await response.text()).toMatch(/^GitHub didn't hand out/);
        expect(log).toHaveBeenCalledOnce();
        log.mockRestore();
    });
});

describe("the jobs of a run", () => {
    it("can be asked for without knowing the attempt", async () => {
        const listRunJobs = vi.fn(async () => ({ jobs: [], total: 0 }));
        deps.listRunJobs = listRunJobs;
        const device = await linkedDevice();
        const run = { repository: "octo/one", runId: 42 };

        const response = await post(routes.runJobs, {
            ...run,
            installationId: 555,
            publicKey: device.publicKeyText,
            timestamp: NOW,
            signature: await device.sign(`backyard-ci:run-jobs:555:octo/one:42:latest:${NOW}`),
        });

        expect(response.status).toBe(200);
        expect(listRunJobs).toHaveBeenCalledWith(555, run);
    });

    it("can be gone", async () => {
        deps.listRunJobs = async () => "gone";
        const device = await linkedDevice();

        const response = await post(routes.runJobs, {
            ...RUN,
            installationId: 555,
            publicKey: device.publicKeyText,
            timestamp: NOW,
            signature: await device.sign(runJobsMessage(555, RUN, NOW)),
        });

        expect(await response.json()).toEqual({ state: "gone" });
    });
});

describe("the log of a job", () => {
    it.each(["gone", "not_finished"] as const)("can be %s", async (state) => {
        deps.jobLogAddress = async () => state;
        const device = await linkedDevice();

        const response = await post(routes.jobLog, {
            ...JOB,
            installationId: 555,
            publicKey: device.publicKeyText,
            timestamp: NOW,
            signature: await device.sign(jobLogMessage(555, JOB, NOW)),
        });

        expect(await response.json()).toEqual({ state });
    });

    it("never has its address logged", async () => {
        const written = (["log", "info", "warn", "error"] as const).map((level) =>
            vi.spyOn(console, level).mockImplementation(() => {}),
        );
        const device = await linkedDevice();

        await post(routes.jobLog, {
            ...JOB,
            installationId: 555,
            publicKey: device.publicKeyText,
            timestamp: NOW,
            signature: await device.sign(jobLogMessage(555, JOB, NOW)),
        });

        for (const spy of written) {
            expect(spy).not.toHaveBeenCalled();
            spy.mockRestore();
        }
    });
});
