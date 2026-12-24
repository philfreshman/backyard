import { afterEach, describe, expect, it, vi } from "vitest";
import { GitHubOAuth, InstallerNotVerifiedError } from "../../src/github/oauth";
import { mockGlobalFetch } from "../support/global-fetch";

const credentials = { clientId: "Iv23abc", clientSecret: "client-secret" };

type Reply = { status?: number; body: unknown };

/** Fake GitHub: answers by "METHOD path" and records requests. */
function fakeGitHub(replies: Record<string, Reply | Reply[]>) {
    const requests: Request[] = [];
    const fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const request = new Request(input, init);
        requests.push(request);
        const url = new URL(request.url);
        const key = `${request.method} ${url.origin}${url.pathname}${url.search}`;
        const reply = replies[key];
        const next = Array.isArray(reply) ? reply.shift() : reply;
        if (!next) return new Response("unexpected request", { status: 599 });
        return Response.json(next.body, { status: next.status ?? 200 });
    });
    return { fetch, requests };
}

const TOKEN = "POST https://github.com/login/oauth/access_token";
const USER = "GET https://api.github.com/user";
const installationsPage = (page: number) =>
    `GET https://api.github.com/user/installations?per_page=100&page=${page}`;

const happyGitHub = (installationIds: number[] = [555]) =>
    fakeGitHub({
        [TOKEN]: { body: { access_token: "user-token", token_type: "bearer" } },
        [USER]: { body: { id: 1001, login: "octocat" } },
        [installationsPage(1)]: { body: { installations: installationIds.map((id) => ({ id })) } },
    });

afterEach(() => {
    vi.restoreAllMocks();
});

describe("GitHubOAuth.resolveInstaller", () => {
    it("returns the numeric user ID of the installer", async () => {
        const github = happyGitHub();
        const oauth = new GitHubOAuth(credentials, github.fetch);

        expect(await oauth.resolveInstaller("code-123", 555)).toBe(1001);
    });

    it("uses the global fetch by default", async () => {
        mockGlobalFetch(happyGitHub().fetch);

        expect(await new GitHubOAuth(credentials).resolveInstaller("code-123", 555)).toBe(1001);
    });

    it("exchanges the code with the App's client credentials", async () => {
        const github = happyGitHub();

        await new GitHubOAuth(credentials, github.fetch).resolveInstaller("code-123", 555);

        const exchange = github.requests[0];
        expect(exchange?.headers.get("accept")).toBe("application/json");
        expect(await exchange?.json()).toEqual({
            client_id: "Iv23abc",
            client_secret: "client-secret",
            code: "code-123",
        });
    });

    it("calls the API with the user token and a User-Agent", async () => {
        const github = happyGitHub();

        await new GitHubOAuth(credentials, github.fetch).resolveInstaller("code-123", 555);

        for (const request of github.requests.slice(1)) {
            expect(request.headers.get("authorization")).toBe("Bearer user-token");
            expect(request.headers.get("user-agent")).toBe("backyard-ci");
        }
    });

    it("refuses when the user can't access the installation", async () => {
        const oauth = new GitHubOAuth(credentials, happyGitHub([777]).fetch);

        await expect(oauth.resolveInstaller("code-123", 555)).rejects.toBeInstanceOf(
            InstallerNotVerifiedError,
        );
    });

    it("looks through every page of installations", async () => {
        const firstPage = Array.from({ length: 100 }, (_, i) => ({ id: i + 1 }));
        const github = fakeGitHub({
            [TOKEN]: { body: { access_token: "user-token" } },
            [USER]: { body: { id: 1001 } },
            [installationsPage(1)]: { body: { installations: firstPage } },
            [installationsPage(2)]: { body: { installations: [{ id: 555 }] } },
        });

        expect(await new GitHubOAuth(credentials, github.fetch).resolveInstaller("c", 555)).toBe(
            1001,
        );
    });

    it("refuses an invalid or expired code", async () => {
        const github = fakeGitHub({ [TOKEN]: { body: { error: "bad_verification_code" } } });

        await expect(
            new GitHubOAuth(credentials, github.fetch).resolveInstaller("stale", 555),
        ).rejects.toBeInstanceOf(InstallerNotVerifiedError);
    });

    it("fails when GitHub's API answers with an error", async () => {
        const github = fakeGitHub({
            [TOKEN]: { body: { access_token: "user-token" } },
            [USER]: { status: 502, body: { message: "bad gateway" } },
        });

        await expect(
            new GitHubOAuth(credentials, github.fetch).resolveInstaller("c", 555),
        ).rejects.toThrow(/502/);
    });
});
