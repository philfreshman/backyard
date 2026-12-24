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

    it.each(["succeeded", "failed", "not_started"] as const)(
        "parses a finished job (%s)",
        (outcome) => {
            expect(
                parseDeviceMessage(
                    `{"type":"job_finished","runId":42,"jobId":9001,"outcome":"${outcome}","detail":"exit 1"}`,
                ),
            ).toEqual({ type: "job_finished", runId: 42, jobId: 9001, outcome, detail: "exit 1" });
        },
    );

    it("parses a finished job without detail", () => {
        expect(
            parseDeviceMessage(
                '{"type":"job_finished","runId":42,"jobId":9001,"outcome":"failed"}',
            ),
        ).toEqual({ type: "job_finished", runId: 42, jobId: 9001, outcome: "failed" });
    });

    it.each([
        ["is too long", "x".repeat(1001), "x".repeat(1000)],
        [
            "would be cut in the middle of an emoji",
            `${"x".repeat(999)}🚀`,
            `${"x".repeat(999)}\uFFFD`,
        ],
    ])("shortens a detail from an older app that %s", (_case, detail, shortened) => {
        const finished = { type: "job_finished", runId: 42, jobId: 9001, outcome: "not_started" };

        const message = parseDeviceMessage(JSON.stringify({ ...finished, detail }));

        // As JSON, because the test runner can't print half a character.
        expect(JSON.stringify(message)).toBe(JSON.stringify({ ...finished, detail: shortened }));
    });

    it("parses the confirmation of a delivery", () => {
        expect(parseDeviceMessage('{"type":"received","delivery":"job:9001"}')).toEqual({
            type: "received",
            delivery: "job:9001",
        });
        const tooLong = JSON.stringify({ type: "received", delivery: "x".repeat(101) });
        expect(parseDeviceMessage(tooLong)).toBeNull();
        expect(parseDeviceMessage('{"type":"received"}')).toBeNull();
    });

    it("parses a pause and its end", () => {
        expect(parseDeviceMessage('{"type":"pause","id":3}')).toEqual({
            type: "pause",
            id: 3,
            onlyIfIdle: false,
        });
        expect(parseDeviceMessage('{"type":"pause","id":3,"onlyIfIdle":true}')).toEqual({
            type: "pause",
            id: 3,
            onlyIfIdle: true,
        });
        expect(parseDeviceMessage('{"type":"resume"}')).toEqual({ type: "resume" });
    });

    it.each([
        ["pause without an ID", '{"type":"pause"}'],
        [
            "pause with a condition that isn't a boolean",
            '{"type":"pause","id":1,"onlyIfIdle":"no"}',
        ],
        ["binary", new ArrayBuffer(2)],
        ["job_finished without jobId", '{"type":"job_finished","runId":42,"outcome":"failed"}'],
        [
            "job_finished with unknown outcome",
            '{"type":"job_finished","runId":42,"jobId":1,"outcome":"meh"}',
        ],
        [
            "job_finished with a detail that isn't text",
            '{"type":"job_finished","runId":42,"jobId":1,"outcome":"failed","detail":["x"]}',
        ],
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
