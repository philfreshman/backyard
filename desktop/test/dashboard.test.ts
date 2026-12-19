// @vitest-environment happy-dom
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { ConnectionStatus, DashboardState, DesktopApi, LinkedInstallation } from "../src/api";
import { mountDashboard } from "../src/dashboard";

class FakeApi implements DesktopApi {
  state: DashboardState = { status: "offline", deviceId: "device-123", links: [] };
  startLink = vi.fn(async () => {});
  unlink = vi.fn(async (installationId: number) => {
    this.state.links = this.state.links.filter((l) => l.installationId !== installationId);
    return this.state.links;
  });
  refreshLinks = vi.fn(async () => this.state.links);
  statusListener?: (status: ConnectionStatus) => void;
  linksListener?: (links: LinkedInstallation[]) => void;
  errorListener?: (message: string) => void;

  async dashboard() {
    return structuredClone(this.state);
  }
  async onStatus(listener: (status: ConnectionStatus) => void) {
    this.statusListener = listener;
  }
  async onLinks(listener: (links: LinkedInstallation[]) => void) {
    this.linksListener = listener;
  }
  async onLinkError(listener: (message: string) => void) {
    this.errorListener = listener;
  }
}

let api: FakeApi;
let root: HTMLElement;

beforeEach(() => {
  api = new FakeApi();
  document.body.innerHTML = "";
  root = document.createElement("div");
  document.body.append(root);
});

const text = (selector: string) => root.querySelector(selector)?.textContent?.trim();
const repositoryNames = () =>
  [...root.querySelectorAll("[data-repository]")].map((item) => item.textContent?.trim());
const button = (name: string) =>
  [...root.querySelectorAll("button")].find((b) => b.textContent?.trim() === name);
const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

describe("dashboard", () => {
  it("shows the connection status and follows changes", async () => {
    await mountDashboard(root, api);
    expect(text("[data-status]")).toBe("Offline");

    api.statusListener?.("online");

    expect(text("[data-status]")).toBe("Online");
    expect(root.querySelector("[data-status]")?.getAttribute("data-status")).toBe("online");
  });

  it("invites linking when nothing is linked", async () => {
    await mountDashboard(root, api);

    expect(text("[data-empty]")).toMatch(/No repositories linked yet/);
  });

  it("lists the repositories of each linked installation", async () => {
    api.state.links = [
      { installationId: 5, repositories: ["octo/one", "octo/two"] },
      { installationId: 9, repositories: [] },
    ];

    await mountDashboard(root, api);

    expect(repositoryNames()).toEqual(["octo/one", "octo/two"]);
    expect(root.querySelectorAll("[data-installation]")).toHaveLength(2);
    expect(text('[data-installation="9"]')).toMatch(/Installation 9/);
  });

  it("refreshes the links from the worker on start", async () => {
    api.refreshLinks.mockResolvedValueOnce([{ installationId: 5, repositories: ["octo/new"] }]);

    await mountDashboard(root, api);
    await flush();

    expect(repositoryNames()).toEqual(["octo/new"]);
  });

  it("starts linking from the Link repository button", async () => {
    await mountDashboard(root, api);

    button("Link repository")?.click();

    expect(api.startLink).toHaveBeenCalledOnce();
  });

  it("unlinks an installation", async () => {
    api.state.links = [{ installationId: 5, repositories: ["octo/one"] }];
    await mountDashboard(root, api);

    button("Unlink")?.click();
    await flush();

    expect(api.unlink).toHaveBeenCalledWith(5);
    expect(repositoryNames()).toEqual([]);
  });

  it("shows links confirmed from a deep link", async () => {
    await mountDashboard(root, api);

    api.linksListener?.([{ installationId: 5, repositories: ["octo/one"] }]);

    expect(repositoryNames()).toEqual(["octo/one"]);
  });

  it("shows linking and unlinking errors", async () => {
    api.state.links = [{ installationId: 5, repositories: [] }];
    api.unlink.mockRejectedValueOnce("worker unreachable");
    await mountDashboard(root, api);

    api.errorListener?.("this link wasn't started from this app");
    expect(text("[data-error]")).toBe("this link wasn't started from this app");

    button("Unlink")?.click();
    await flush();
    expect(text("[data-error]")).toBe("worker unreachable");
  });

  it("renders repository names as text, not HTML", async () => {
    api.state.links = [{ installationId: 5, repositories: ["<img src=x onerror=alert(1)>"] }];

    await mountDashboard(root, api);

    expect(root.querySelector("img")).toBeNull();
  });

  it("shows the device ID", async () => {
    await mountDashboard(root, api);

    expect(text("[data-device-id]")).toBe("device-123");
  });
});
