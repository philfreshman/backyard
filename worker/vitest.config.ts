import { generateKeyPairSync } from "node:crypto";
import { cloudflareTest } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";

// The App's private key, generated for each test run so no key is ever committed. A real key
// lets the end-to-end tests run the GitHub client unchanged against a fake GitHub.
const { privateKey } = generateKeyPairSync("rsa", {
    modulusLength: 2048,
    privateKeyEncoding: { type: "pkcs1", format: "pem" },
    publicKeyEncoding: { type: "spki", format: "pem" },
});

// Tests run inside the Workers runtime (workerd) with the bindings from wrangler.toml.
export default defineConfig({
    plugins: [
        cloudflareTest({
            wrangler: { configPath: "./wrangler.toml" },
            miniflare: {
                bindings: {
                    GITHUB_APP_ID: "1",
                    GITHUB_APP_PRIVATE_KEY: privateKey,
                    GITHUB_WEBHOOK_SECRET: "secret",
                    GITHUB_CLIENT_ID: "id",
                    GITHUB_CLIENT_SECRET: "client-secret",
                },
            },
        }),
    ],
});
