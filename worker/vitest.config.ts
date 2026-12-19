import { cloudflareTest } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";

// Tests run inside the Workers runtime (workerd) with the bindings from wrangler.toml.
export default defineConfig({
  plugins: [
    cloudflareTest({
      wrangler: { configPath: "./wrangler.toml" },
      miniflare: {
        bindings: {
          GITHUB_APP_ID: "1",
          GITHUB_APP_PRIVATE_KEY: "key",
          GITHUB_WEBHOOK_SECRET: "secret",
          GITHUB_CLIENT_ID: "id",
          GITHUB_CLIENT_SECRET: "client-secret",
        },
      },
    }),
  ],
});
