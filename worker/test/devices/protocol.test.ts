import { describe, expect, it } from "vitest";
import { connectMessage, parseDeviceMessage } from "../../src/devices/protocol";

describe("parseDeviceMessage", () => {
  it("parses an auth response", () => {
    expect(parseDeviceMessage('{"type":"auth","signature":"abc"}')).toEqual({
      type: "auth",
      signature: "abc",
    });
  });

  it("parses a heartbeat", () => {
    expect(parseDeviceMessage('{"type":"ping"}')).toEqual({ type: "ping" });
  });

  it.each([
    ["binary", new ArrayBuffer(2)],
    ["not JSON", "{"],
    ["not an object", "[]"],
    ["unknown type", '{"type":"hello"}'],
    ["auth without signature", '{"type":"auth"}'],
    ["auth with a non-string signature", '{"type":"auth","signature":1}'],
  ])("rejects %s", (_case, message) => {
    expect(parseDeviceMessage(message)).toBeNull();
  });
});

describe("connectMessage", () => {
  it("binds the signature to the device and the challenge", () => {
    expect(connectMessage("device-1", "nonce-1")).toBe("backyard-ci:connect:device-1:nonce-1");
  });
});
