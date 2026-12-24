import { beforeAll, describe, expect, it } from "vitest";
import { InvalidTokenError, verifyActionsToken } from "../../src/github/oidc";
import { createRsaKey, type RsaKey } from "../support/rsa";

const NOW = 1_800_000_000; // seconds
let key: RsaKey;
let otherKey: RsaKey;

beforeAll(async () => {
    [key, otherKey] = [await createRsaKey("github-key"), await createRsaKey("other-key")];
});

const claims = (overrides: Record<string, unknown> = {}) => ({
    iss: "https://token.actions.githubusercontent.com",
    aud: "backyard-ci",
    iat: NOW - 10,
    nbf: NOW - 10,
    exp: NOW + 300,
    run_id: "42",
    repository: "octo/repo",
    repository_id: "7",
    actor_id: "1001",
    event_name: "push",
    ...overrides,
});

const verify = (token: string) =>
    verifyActionsToken(token, { keys: async () => [key.jwk], now: () => NOW * 1000 });

describe("verifyActionsToken", () => {
    it("returns the run the token was issued for", async () => {
        expect(await verify(await key.sign(claims()))).toEqual({
            runId: 42,
            repository: "octo/repo",
            repositoryId: 7,
        });
    });

    it("accepts the audience inside a list", async () => {
        await expect(
            verify(await key.sign(claims({ aud: ["other", "backyard-ci"] }))),
        ).resolves.toBeTruthy();
    });

    it.each([
        ["another audience", { aud: "sts.amazonaws.com" }],
        ["another issuer", { iss: "https://evil.example" }],
        ["an expired token", { exp: NOW - 1 }],
        ["a token that isn't valid yet", { nbf: NOW + 60 }],
        ["a token without expiry", { exp: undefined }],
        ["a token without run_id", { run_id: undefined }],
        ["a non-numeric run_id", { run_id: "42abc" }],
        ["a token without repository", { repository: undefined }],
    ])("rejects %s", async (_case, overrides) => {
        await expect(verify(await key.sign(claims(overrides)))).rejects.toBeInstanceOf(
            InvalidTokenError,
        );
    });

    it("rejects a token signed by another key with the same kid", async () => {
        const forged = await otherKey.sign(claims(), { kid: "github-key" });

        await expect(verify(forged)).rejects.toBeInstanceOf(InvalidTokenError);
    });

    it("rejects a token signed by a key GitHub doesn't publish", async () => {
        await expect(verify(await otherKey.sign(claims()))).rejects.toBeInstanceOf(
            InvalidTokenError,
        );
    });

    it.each(["none", "HS256"])("rejects alg %s", async (alg) => {
        await expect(verify(await key.sign(claims(), { alg }))).rejects.toBeInstanceOf(
            InvalidTokenError,
        );
    });

    it("rejects a tampered payload", async () => {
        const [header, , signature] = (await key.sign(claims())).split(".");
        const payload = btoa(JSON.stringify(claims({ run_id: "43" }))).replace(/=+$/, "");

        await expect(verify(`${header}.${payload}.${signature}`)).rejects.toBeInstanceOf(
            InvalidTokenError,
        );
    });

    it.each(["", "a.b", "a.b.c.d", "!!.??.**"])("rejects malformed token %j", async (token) => {
        await expect(verify(token)).rejects.toBeInstanceOf(InvalidTokenError);
    });
});
