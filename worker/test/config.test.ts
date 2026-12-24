import { describe, expect, it } from "vitest";
import { loadConfig } from "../src/config";

const env = {
    GITHUB_APP_ID: "123456",
    GITHUB_APP_PRIVATE_KEY: "-----BEGIN PRIVATE KEY-----\nabc\n-----END PRIVATE KEY-----\n",
    GITHUB_WEBHOOK_SECRET: "s3cret",
    GITHUB_CLIENT_ID: "Iv23abc",
    GITHUB_CLIENT_SECRET: "client-s3cret",
};

describe("loadConfig", () => {
    it("reads the GitHub App credentials from the Worker secrets", () => {
        expect(loadConfig(env)).toEqual({
            github: {
                appId: "123456",
                privateKey: env.GITHUB_APP_PRIVATE_KEY,
                webhookSecret: "s3cret",
                clientId: "Iv23abc",
                clientSecret: "client-s3cret",
            },
        });
    });

    it.each(Object.keys(env))("fails when %s is missing", (name) => {
        expect(() => loadConfig({ ...env, [name]: undefined })).toThrow(name);
    });

    it("fails when a secret is blank", () => {
        expect(() => loadConfig({ ...env, GITHUB_WEBHOOK_SECRET: "  " })).toThrow(
            "GITHUB_WEBHOOK_SECRET",
        );
    });

    it("names every missing secret at once", () => {
        expect(() => loadConfig({})).toThrow(/GITHUB_APP_ID.*GITHUB_CLIENT_SECRET/s);
    });

    it("never includes secret values in the error", () => {
        expect(() => loadConfig({ ...env, GITHUB_APP_ID: undefined })).not.toThrow(/s3cret/);
    });
});
