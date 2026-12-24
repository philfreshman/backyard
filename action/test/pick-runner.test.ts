import { describe, expect, it, vi } from "vitest";
import { FALLBACK_RUNNER, type PickOptions, pickRunner } from "../src/pick-runner";

const workerUrl = "https://backyard-ci.example.workers.dev";

function setup(overrides: Partial<PickOptions> = {}) {
    const requests: Request[] = [];
    const options: PickOptions = {
        workerUrl,
        runId: "42",
        timeoutMs: 1_000,
        getIdToken: vi.fn(async () => "oidc-token"),
        fetch: vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
            requests.push(new Request(input, init));
            return Response.json({ runner: "backyard-42" });
        }),
        ...overrides,
    };
    return { options, requests };
}

const answering = (response: () => Response | Promise<Response>) =>
    vi.fn(async () => response()) as unknown as typeof fetch;

describe("pickRunner", () => {
    it("returns the worker's runner for this run", async () => {
        const { options } = setup();

        expect(await pickRunner(options)).toEqual({ runner: "backyard-42" });
    });

    it("asks for an OIDC token with audience backyard-ci", async () => {
        const { options } = setup();

        await pickRunner(options);

        expect(options.getIdToken).toHaveBeenCalledWith("backyard-ci");
    });

    it("sends the token and the image to the worker's pick endpoint", async () => {
        const { options, requests } = setup({ image: "ghcr.io/catthehacker/ubuntu:act-24.04" });

        await pickRunner(options);

        const [request] = requests;
        expect(request?.method).toBe("POST");
        expect(request?.url).toBe(`${workerUrl}/pick`);
        expect(request?.headers.get("authorization")).toBe("Bearer oidc-token");
        expect(await request?.json()).toEqual({ image: "ghcr.io/catthehacker/ubuntu:act-24.04" });
    });

    it("sends an empty body without an image", async () => {
        const { options, requests } = setup();

        await pickRunner(options);

        expect(await requests[0]?.json()).toEqual({});
    });

    it("passes on the worker's reason for falling back", async () => {
        const { options } = setup({
            fetch: answering(() =>
                Response.json({ runner: "ubuntu-latest", reason: "device_offline" }),
            ),
        });

        expect(await pickRunner(options)).toEqual({
            runner: FALLBACK_RUNNER,
            reason: "device_offline",
        });
    });

    it("tolerates a trailing slash on the worker URL", async () => {
        const { options, requests } = setup({ workerUrl: `${workerUrl}/` });

        await pickRunner(options);

        expect(requests[0]?.url).toBe(`${workerUrl}/pick`);
    });

    describe("falls back to ubuntu-latest", () => {
        it("without an OIDC token (fork PRs, missing id-token permission)", async () => {
            const { options } = setup({
                getIdToken: vi.fn(async () => {
                    throw new Error("Unable to get ACTIONS_ID_TOKEN_REQUEST_URL env variable");
                }),
            });

            expect(await pickRunner(options)).toEqual({
                runner: FALLBACK_RUNNER,
                reason: "no_oidc_token",
            });
            expect(options.fetch).not.toHaveBeenCalled();
        });

        it("when the worker is down", async () => {
            const { options } = setup({
                fetch: vi.fn(async () => {
                    throw new TypeError("fetch failed");
                }),
            });

            expect(await pickRunner(options)).toEqual({
                runner: FALLBACK_RUNNER,
                reason: "worker_unreachable",
            });
        });

        it("when the worker answers with an error", async () => {
            const { options } = setup({
                fetch: answering(() => new Response("oops", { status: 500 })),
            });

            expect(await pickRunner(options)).toEqual({
                runner: FALLBACK_RUNNER,
                reason: "worker_error",
            });
        });

        it("when the worker takes too long", async () => {
            const { options } = setup({
                timeoutMs: 20,
                fetch: vi.fn(
                    (_input: string | URL | Request, init?: RequestInit) =>
                        new Promise<Response>((_resolve, reject) =>
                            init?.signal?.addEventListener("abort", () =>
                                reject(init.signal?.reason),
                            ),
                        ),
                ),
            });

            expect(await pickRunner(options)).toEqual({
                runner: FALLBACK_RUNNER,
                reason: "timeout",
            });
        });

        it("when getting the token takes too long", async () => {
            const { options } = setup({
                timeoutMs: 20,
                getIdToken: vi.fn(() => new Promise<string>(() => {})),
            });

            expect(await pickRunner(options)).toEqual({
                runner: FALLBACK_RUNNER,
                reason: "timeout",
            });
        });

        it.each([
            ["not JSON", () => new Response("<html>")],
            ["no runner", () => Response.json({})],
            ["an unknown label", () => Response.json({ runner: "self-hosted" })],
            ["another run's label", () => Response.json({ runner: "backyard-43" })],
        ])("when the answer is %s", async (_case, response) => {
            const { options } = setup({ fetch: answering(response) });

            expect(await pickRunner(options)).toEqual({
                runner: FALLBACK_RUNNER,
                reason: "invalid_response",
            });
        });
    });
});
