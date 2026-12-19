import { describe, expect, it, vi } from "vitest";
import { FALLBACK_RUNNER } from "../src/pick-runner";
import { run } from "../src/run";

const io = () => ({ setOutput: vi.fn(), warning: vi.fn() });

describe("run", () => {
  it("sets the picked runner as the `runner` output", async () => {
    const actions = io();

    await run(async () => "backyard-42", actions);

    expect(actions.setOutput).toHaveBeenCalledWith("runner", "backyard-42");
    expect(actions.warning).not.toHaveBeenCalled();
  });

  it("falls back to the hosted runner and warns when picking fails", async () => {
    const actions = io();

    await run(async () => {
      throw new Error("worker down");
    }, actions);

    expect(actions.setOutput).toHaveBeenCalledWith("runner", FALLBACK_RUNNER);
    expect(actions.warning).toHaveBeenCalledWith(expect.stringContaining("worker down"));
  });
});
