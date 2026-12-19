import { describe, expect, it } from "vitest";
import worker from "../src/index";

const call = (path: string, init?: RequestInit) =>
  worker.fetch(new Request(`https://worker.test${path}`, init));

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
