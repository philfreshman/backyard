import { invoke as callShell } from "@tauri-apps/api/core";
import { beforeEach, expect, it, vi } from "vitest";
import { invoke } from "../src/api/invoke";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }));
const shell = vi.mocked(callShell);

beforeEach(() => {
    shell.mockReset();
});

it("returns what the command returns", async () => {
    shell.mockResolvedValue(3);

    expect(await invoke("count", { from: 1 })).toBe(3);
    expect(shell.mock.calls).toEqual([["count", { from: 1 }]]);
});

it("logs an error that only the window would show, and passes it on", async () => {
    shell.mockRejectedValueOnce("no engine").mockResolvedValueOnce(undefined);

    await expect(invoke("image_cache")).rejects.toBe("no engine");

    expect(shell).toHaveBeenLastCalledWith("log_failure", {
        command: "image_cache",
        error: "no engine",
    });
});

it("passes the error on even if it can't be logged", async () => {
    shell.mockRejectedValueOnce("no engine").mockRejectedValueOnce("no such command");

    await expect(invoke("image_cache")).rejects.toBe("no engine");
});
