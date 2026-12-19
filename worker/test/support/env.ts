import type { Env } from "../../src/index";
import { StorageLinkStore } from "../../src/links/store";
import { MemoryStorage } from "./memory-storage";

/** A complete Worker env with fake secrets and an in-memory link registry. */
export function testEnv(): Env {
  const registry = new StorageLinkStore(new MemoryStorage());
  return {
    GITHUB_APP_ID: "1",
    GITHUB_APP_PRIVATE_KEY: "key",
    GITHUB_WEBHOOK_SECRET: "secret",
    GITHUB_CLIENT_ID: "id",
    GITHUB_CLIENT_SECRET: "client-secret",
    LINKS: { idFromName: (name: string) => name, get: () => registry },
  } as unknown as Env;
}
