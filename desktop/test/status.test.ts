import { describe, expect, it } from "vitest";
import { statusLabel } from "../src/app/status";

describe("statusLabel", () => {
    it("shows Online when the device is connected", () => {
        expect(statusLabel("online")).toBe("Online");
    });

    it("shows Offline when the device is disconnected", () => {
        expect(statusLabel("offline")).toBe("Offline");
    });
});
