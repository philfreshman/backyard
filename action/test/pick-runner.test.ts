import { describe, expect, it } from "vitest";
import { FALLBACK_RUNNER, pickRunner } from "../src/pick-runner";

describe("pickRunner", () => {
  it("falls back to the GitHub-hosted runner", async () => {
    expect(await pickRunner()).toBe(FALLBACK_RUNNER);
  });

  it("uses ubuntu-latest as the fallback", () => {
    expect(FALLBACK_RUNNER).toBe("ubuntu-latest");
  });
});
