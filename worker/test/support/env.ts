import { env } from "cloudflare:test";
import type { Env } from "../../src/index";

/** The Worker env from wrangler.toml with test secrets (see vitest.config.ts). */
export const testEnv = (): Env => env;
