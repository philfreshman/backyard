import { describe, expect, it } from "vitest";
import worker from "../../src/index";
import { testEnv } from "../support/env";

const call = (path: string, init?: RequestInit) =>
    worker.fetch(new Request(`https://worker.test${path}`, init), testEnv());

describe("linking routes", () => {
    it("serves the GitHub setup redirect", async () => {
        const response = await call("/github/setup?installation_id=555");

        expect(response.status).toBe(400);
    });

    it.each([
        "/links/confirm",
        "/links/unlink",
        "/links/repositories",
        "/links/workflows",
        "/links/run-jobs",
        "/links/job-log",
    ])("accepts device requests on POST %s", async (path) => {
        expect((await call(path, { method: "POST", body: "{}" })).status).toBe(400);
        expect((await call(path)).status).toBe(405);
    });
});
