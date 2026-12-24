import { exports } from "cloudflare:workers";
import { describe, expect, it } from "vitest";

const call = (init?: RequestInit) =>
    exports.default.fetch(new Request("https://worker.test/pick", init));

describe("/pick", () => {
    it("is served on POST and falls back without a token", async () => {
        const response = await call({ method: "POST" });

        expect(response.status).toBe(200);
        expect(await response.json()).toEqual({ runner: "ubuntu-latest", reason: "missing_token" });
    });

    it("falls back for a token that isn't a JWT", async () => {
        const response = await call({ method: "POST", headers: { authorization: "Bearer nope" } });

        expect(await response.json()).toEqual({ runner: "ubuntu-latest", reason: "invalid_token" });
    });

    it("only accepts POST", async () => {
        expect((await call()).status).toBe(405);
    });
});
