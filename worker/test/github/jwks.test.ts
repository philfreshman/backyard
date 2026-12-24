import { describe, expect, it, vi } from "vitest";
import { JwksCache } from "../../src/github/jwks";

const jwks = (kids: string[]) => Response.json({ keys: kids.map((kid) => ({ kid, kty: "RSA" })) });

describe("JwksCache", () => {
    it("fetches GitHub's JWKS once and reuses it", async () => {
        const fetchFn = vi.fn(async () => jwks(["a"]));
        const cache = new JwksCache(fetchFn, () => 0);

        await cache.keys();
        const keys = await cache.keys();

        expect(keys.map((k) => k.kid)).toEqual(["a"]);
        expect(fetchFn).toHaveBeenCalledTimes(1);
        expect(fetchFn).toHaveBeenCalledWith(
            "https://token.actions.githubusercontent.com/.well-known/jwks",
        );
    });

    it("refetches after an hour", async () => {
        let now = 0;
        const fetchFn = vi.fn(async () => jwks(["a"]));
        const cache = new JwksCache(fetchFn, () => now);
        await cache.keys();

        now = 60 * 60_000 + 1;
        await cache.keys();

        expect(fetchFn).toHaveBeenCalledTimes(2);
    });

    it("refetches when asked for a key it doesn't know (key rotation)", async () => {
        const fetchFn = vi
            .fn()
            .mockResolvedValueOnce(jwks(["a"]))
            .mockResolvedValueOnce(jwks(["a", "b"]));
        let now = 0;
        const cache = new JwksCache(fetchFn, () => now);
        await cache.keys();

        now = 60_000;
        const keys = await cache.keys("b");

        expect(keys.map((k) => k.kid)).toEqual(["a", "b"]);
    });

    it("refetches for unknown keys at most once a minute", async () => {
        // Otherwise every request with a made-up `kid` would make the worker call GitHub.
        const fetchFn = vi.fn(async () => jwks(["a"]));
        let now = 0;
        const cache = new JwksCache(fetchFn, () => now);
        await cache.keys();

        now = 59_999;
        const keys = await cache.keys("made-up");
        await cache.keys("also-made-up");

        expect(keys.map((k) => k.kid)).toEqual(["a"]);
        expect(fetchFn).toHaveBeenCalledTimes(1);
    });

    it("fails when GitHub's JWKS can't be fetched", async () => {
        const cache = new JwksCache(
            async () => new Response("down", { status: 503 }),
            () => 0,
        );

        await expect(cache.keys()).rejects.toThrow(/503/);
    });
});
