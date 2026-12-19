// @vitest-environment happy-dom
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { EngineApi, EngineChoice, EngineStatus } from "../src/api";
import { mountEngineSettings } from "../src/settings";

const engines: EngineStatus["engines"] = [
  { kind: "orbstack", label: "OrbStack", socket: "/Users/me/.orbstack/run/docker.sock" },
  { kind: "docker-desktop", label: "Docker Desktop", socket: "/Users/me/.docker/run/docker.sock" },
  { kind: "colima", label: "Colima", socket: null },
];

function statusFor(choice: EngineChoice): EngineStatus {
  const socket =
    choice.mode === "socket"
      ? choice.path
      : choice.mode === "engine"
        ? (engines.find((e) => e.kind === choice.kind)?.socket ?? null)
        : (engines[0]?.socket ?? null);
  return {
    choice,
    engines,
    socket,
    health: socket
      ? { state: "healthy", product: "OrbStack", version: "27.3.1", apiVersion: "1.47" }
      : { state: "unreachable", error: "Colima was not found on this machine" },
  };
}

class FakeEngineApi implements EngineApi {
  choice: EngineChoice = { mode: "auto" };
  engineStatus = vi.fn(async () => statusFor(this.choice));
  setEngine = vi.fn(async (choice: EngineChoice) => {
    this.choice = choice;
    return statusFor(choice);
  });
}

let api: FakeEngineApi;
let root: HTMLElement;

beforeEach(() => {
  api = new FakeEngineApi();
  document.body.innerHTML = "";
  root = document.createElement("div");
  document.body.append(root);
});

const radio = (value: string) =>
  root.querySelector<HTMLInputElement>(`input[name="engine"][value="${value}"]`);
const text = (selector: string) => root.querySelector(selector)?.textContent?.trim();
const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

describe("engine settings", () => {
  it("lists automatic, every known engine and a custom socket", async () => {
    await mountEngineSettings(root, api);

    const options = [...root.querySelectorAll<HTMLInputElement>('input[name="engine"]')];
    expect(options.map((o) => o.value)).toEqual([
      "auto",
      "orbstack",
      "docker-desktop",
      "colima",
      "socket",
    ]);
    expect(radio("auto")?.checked).toBe(true);
  });

  it("marks engines that were not found and disables them", async () => {
    await mountEngineSettings(root, api);

    expect(radio("colima")?.disabled).toBe(true);
    expect(text('[data-engine="colima"]')).toMatch(/Not found/);
    expect(text('[data-engine="orbstack"]')).toMatch(/Detected/);
  });

  it("shows the socket in use and the engine's health", async () => {
    await mountEngineSettings(root, api);

    expect(text("[data-engine-socket]")).toBe("/Users/me/.orbstack/run/docker.sock");
    expect(text("[data-engine-health]")).toBe("Connected · OrbStack 27.3.1 (API 1.47)");
    expect(root.querySelector("[data-engine-health]")?.getAttribute("data-state")).toBe("healthy");
  });

  it("switches to an engine when it is picked", async () => {
    await mountEngineSettings(root, api);

    const docker = radio("docker-desktop");
    if (docker) docker.checked = true;
    docker?.dispatchEvent(new Event("change"));
    await flush();

    expect(api.setEngine).toHaveBeenCalledWith({ mode: "engine", kind: "docker-desktop" });
    expect(text("[data-engine-socket]")).toBe("/Users/me/.docker/run/docker.sock");
  });

  it("saves a custom socket path", async () => {
    await mountEngineSettings(root, api);

    const input = root.querySelector<HTMLInputElement>("[data-socket-path]");
    if (input) input.value = "/tmp/podman.sock";
    root.querySelector<HTMLFormElement>("[data-socket-form]")?.requestSubmit();
    await flush();

    expect(api.setEngine).toHaveBeenCalledWith({ mode: "socket", path: "/tmp/podman.sock" });
    expect(radio("socket")?.checked).toBe(true);
    expect(text("[data-engine-socket]")).toBe("/tmp/podman.sock");
  });

  it("shows a saved custom socket", async () => {
    api.choice = { mode: "socket", path: "/tmp/podman.sock" };

    await mountEngineSettings(root, api);

    expect(radio("socket")?.checked).toBe(true);
    expect(root.querySelector<HTMLInputElement>("[data-socket-path]")?.value).toBe(
      "/tmp/podman.sock",
    );
  });

  it("explains an unreachable engine", async () => {
    api.choice = { mode: "engine", kind: "colima" };

    await mountEngineSettings(root, api);

    expect(text("[data-engine-health]")).toBe(
      "Not reachable: Colima was not found on this machine",
    );
    expect(text("[data-engine-socket]")).toBe("None");
  });

  it("checks the engine again on request", async () => {
    await mountEngineSettings(root, api);

    [...root.querySelectorAll("button")].find((b) => b.textContent === "Check again")?.click();
    await flush();

    expect(api.engineStatus).toHaveBeenCalledTimes(2);
  });
});
