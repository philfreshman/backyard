import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

export default defineConfig({
  resolve: {
    alias: {
      // Workers runtime module; unit tests run in Node with a minimal stand-in.
      "cloudflare:workers": fileURLToPath(
        new URL("./test/support/cloudflare-workers.ts", import.meta.url),
      ),
    },
  },
});
