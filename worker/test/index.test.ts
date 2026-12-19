import { describe, expect, it } from "vitest";
import worker from "../src/index";

const call = (path: string, init?: RequestInit) =>
  worker.fetch(new Request(`https://worker.test${path}`, init), {});

describe("worker", () => {
  it("answers the health check", async () => {
    const response = await call("/health");

    expect(response.status).toBe(200);
    expect(await response.text()).toBe("ok");
  });

  it("returns 404 for unknown routes", async () => {
    const response = await call("/nope");

    expect(response.status).toBe(404);
  });

  it("only answers GET on the health check", async () => {
    const response = await call("/health", { method: "POST" });

    expect(response.status).toBe(405);
  });
});

describe("worker /github/webhook", () => {
  it("is wired up and rejects unsigned deliveries", async () => {
    const env = {
      GITHUB_APP_ID: "1",
      GITHUB_APP_PRIVATE_KEY: "key",
      GITHUB_WEBHOOK_SECRET: "secret",
      GITHUB_CLIENT_ID: "id",
      GITHUB_CLIENT_SECRET: "client-secret",
    };
    const response = await worker.fetch(
      new Request("https://worker.test/github/webhook", { method: "POST", body: "{}" }),
      env,
    );

    expect(response.status).toBe(401);
  });

  it("only accepts POST", async () => {
    const response = await call("/github/webhook");

    expect(response.status).toBe(405);
  });
});
