import { describe, expect, it } from "vitest";
import { deviceIdFor, isDeviceId, verifyDeviceSignature } from "../../src/links/device-key";
import { createDevice } from "../support/device";

describe("deviceIdFor", () => {
    it("is derived from the public key, so a device can't claim another's ID", async () => {
        const [a, b] = [await createDevice(), await createDevice()];

        expect(await deviceIdFor(a.publicKey)).toBe(await deviceIdFor(a.publicKey));
        expect(await deviceIdFor(a.publicKey)).not.toBe(await deviceIdFor(b.publicKey));
        expect(await deviceIdFor(a.publicKey)).toMatch(/^[A-Za-z0-9_-]{43}$/);
    });
});

describe("verifyDeviceSignature", () => {
    it("accepts a signature by the device's key", async () => {
        const device = await createDevice();

        expect(
            await verifyDeviceSignature(device.publicKey, "hello", await device.sign("hello")),
        ).toBe(true);
    });

    it("rejects a signature over another message", async () => {
        const device = await createDevice();

        expect(
            await verifyDeviceSignature(device.publicKey, "hello", await device.sign("bye")),
        ).toBe(false);
    });

    it("rejects a signature by another key", async () => {
        const [device, other] = [await createDevice(), await createDevice()];

        expect(
            await verifyDeviceSignature(device.publicKey, "hello", await other.sign("hello")),
        ).toBe(false);
    });

    it("rejects malformed keys and signatures instead of throwing", async () => {
        const device = await createDevice();

        expect(
            await verifyDeviceSignature(new Uint8Array(3), "hello", await device.sign("hello")),
        ).toBe(false);
        expect(await verifyDeviceSignature(device.publicKey, "hello", "not base64url!")).toBe(
            false,
        );
    });
});

describe("isDeviceId", () => {
    it("accepts IDs made by deviceIdFor", async () => {
        expect(isDeviceId(await deviceIdFor((await createDevice()).publicKey))).toBe(true);
    });

    it.each(["", "abc", "A".repeat(44), `${"A".repeat(42)}!`])("rejects %j", (value) => {
        expect(isDeviceId(value)).toBe(false);
    });
});
