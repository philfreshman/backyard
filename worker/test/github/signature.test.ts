import { describe, expect, it } from "vitest";
import { verifySignature } from "../../src/github/signature";
import { sign } from "../support/sign";

const secret = "It's a Secret to Everybody";
const body = "Hello, World!";

describe("verifySignature", () => {
    it("accepts GitHub's documented example signature", async () => {
        // https://docs.github.com/en/webhooks/using-webhooks/validating-webhook-deliveries#testing-the-webhook-payload-validation
        const header = "sha256=757107ea0eb2509fc211221cce984b8a37570b6d7586c22c46f4379c8b043e17";

        expect(await verifySignature(secret, body, header)).toBe(true);
    });

    it("accepts a valid signature", async () => {
        expect(await verifySignature(secret, body, await sign(secret, body))).toBe(true);
    });

    it("accepts an upper-case hex digest", async () => {
        const header = (await sign(secret, body)).replace(/[0-9a-f]{64}/, (hex) =>
            hex.toUpperCase(),
        );

        expect(await verifySignature(secret, body, header)).toBe(true);
    });

    it("rejects a missing signature", async () => {
        expect(await verifySignature(secret, body, null)).toBe(false);
    });

    it("rejects a signature made with another secret", async () => {
        expect(await verifySignature(secret, body, await sign("other", body))).toBe(false);
    });

    it("rejects a signature for another body", async () => {
        expect(await verifySignature(secret, `${body}!`, await sign(secret, body))).toBe(false);
    });

    it.each([
        ["empty", ""],
        ["no algorithm prefix", "757107ea0eb2509fc211221cce984b8a37570b6d7586c22c46f4379c8b043e17"],
        ["sha1 prefix", "sha1=757107ea0eb2509fc211221cce984b8a37570b6d7586c22c46f4379c8b043e17"],
        ["too short", "sha256=757107ea"],
        ["not hex", `sha256=${"zz".repeat(32)}`],
    ])("rejects a malformed signature (%s)", async (_case, header) => {
        expect(await verifySignature(secret, body, header)).toBe(false);
    });
});
