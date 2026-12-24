import { describe, expect, it } from "vitest";
import { decodeBase64Url, encodeBase64Url } from "../src/encoding";

describe("base64url", () => {
    it("encodes without padding using the URL-safe alphabet", () => {
        expect(encodeBase64Url(new Uint8Array([251, 255, 191]))).toBe("-_-_");
        expect(encodeBase64Url(new Uint8Array([1]))).toBe("AQ");
    });

    it("round-trips bytes", () => {
        const bytes = crypto.getRandomValues(new Uint8Array(33));

        expect(decodeBase64Url(encodeBase64Url(bytes))).toEqual(bytes);
    });

    it.each(["a+b", "a/b", "AQ==", "A", "é"])("rejects non-base64url input %j", (text) => {
        expect(decodeBase64Url(text)).toBeNull();
    });
});
