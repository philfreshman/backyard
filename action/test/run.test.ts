import { describe, expect, it, vi } from "vitest";
import { FALLBACK_RUNNER } from "../src/pick-runner";
import { run } from "../src/run";

const io = () => ({ setOutput: vi.fn(), info: vi.fn(), warning: vi.fn() });

describe("run", () => {
    it("sets the picked runner as the `runner` output", async () => {
        const actions = io();

        await run(async () => ({ runner: "backyard-42" }), actions);

        expect(actions.setOutput).toHaveBeenCalledWith("runner", "backyard-42");
        expect(actions.info).toHaveBeenCalledWith("Jobs run on backyard-42 (your device).");
        expect(actions.warning).not.toHaveBeenCalled();
    });

    it("explains why the run goes to GitHub-hosted runners", async () => {
        const actions = io();

        await run(async () => ({ runner: FALLBACK_RUNNER, reason: "device_offline" }), actions);

        expect(actions.setOutput).toHaveBeenCalledWith("runner", FALLBACK_RUNNER);
        expect(actions.info).toHaveBeenCalledWith("Jobs run on ubuntu-latest (device_offline).");
    });

    it("falls back to the hosted runner and warns when picking fails unexpectedly", async () => {
        const actions = io();

        await run(async () => {
            throw new Error("boom");
        }, actions);

        expect(actions.setOutput).toHaveBeenCalledWith("runner", FALLBACK_RUNNER);
        expect(actions.warning).toHaveBeenCalledWith(expect.stringContaining("boom"));
    });
});
