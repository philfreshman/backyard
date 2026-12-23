// @vitest-environment happy-dom
import { beforeEach, describe, expect, it, vi } from "vitest";
import type {
  ConnectionStatus,
  DashboardState,
  DesktopApi,
  EngineApi,
  EngineStatus,
  LinkedInstallation,
  RepositoryCheck,
} from "../src/api";
import { mountDashboard } from "../src/dashboard";

const engineStatus: EngineStatus = {
  choice: { mode: "auto" },
  engines: [{ kind: "orbstack", label: "OrbStack", socket: "/o.sock" }],
  socket: "/o.sock",
  health: { state: "healthy", product: "OrbStack", version: "27.3.1", apiVersion: "1.47" },
};

class FakeApi implements DesktopApi, EngineApi {
  engineStatus = vi.fn(async () => engineStatus);
  setEngine = vi.fn(async () => engineStatus);
  imageCache = vi.fn(async () => ({ images: [], totalSize: 0 }));
  pruneImages = vi.fn(async () => ({ spaceReclaimed: 0 }));
  async onImagesChanged() {}
  cacheSizes = vi.fn(async () => ({
    tools: { volumes: 0, size: 0 },
    gitAndPackages: { volumes: 0, size: 0 },
  }));
  clearCache = vi.fn(async () => ({ removed: 0, inUse: 0 }));
  async onCachesChanged() {}
  state: DashboardState = {
    status: "offline",
    deviceId: "device-123",
    links: [],
    repositoryImages: {},
    defaultImage: "ghcr.io/catthehacker/ubuntu:act-24.04",
    suggestedImages: [
      "ghcr.io/catthehacker/ubuntu:act-24.04",
      "ghcr.io/catthehacker/ubuntu:full-24.04",
    ],
  };
  setRepositoryImage = vi.fn(async (repository: string, image: string | null) => {
    const images = { ...this.state.repositoryImages };
    if (image) images[repository] = image;
    else delete images[repository];
    this.state.repositoryImages = images;
    return images;
  });
  checkWorkflows = vi.fn(async (): Promise<RepositoryCheck> => ({
    state: "not_set_up",
    workflows: [],
  }));
  proposeWorkflow = vi.fn(async () => Promise.reject("not expected"));
  editWorkflowOnGithub = vi.fn(async () => Promise.reject("not expected"));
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

  it("checks the workflows of each repository once", async () => {
    api.state.links = [{ installationId: 5, repositories: ["octo/one", "octo/two"] }];

    await mountDashboard(root, api);
    await flush(); // the refreshed links draw the list a second time

    expect(api.checkWorkflows.mock.calls).toEqual([
      [5, "octo/one"],
      [5, "octo/two"],
    ]);
    expect(root.querySelectorAll("[data-check-state]")).toHaveLength(2);
    expect(text("[data-check-state]")).toBe("Not set up");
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

  it("opens the settings page from the sidebar and loads the engine status once", async () => {
    await mountDashboard(root, api);
    const nav = (page: string) => root.querySelector<HTMLElement>(`[data-nav="${page}"]`);
    const page = (name: string) => root.querySelector<HTMLElement>(`[data-page="${name}"]`);
    expect(page("settings")?.hidden).toBe(true);

    nav("settings")?.click();
    await flush();

    expect(page("settings")?.hidden).toBe(false);
    expect(page("dashboard")?.hidden).toBe(true);
    expect(text("[data-engine-socket]")).toBe("/o.sock");

    nav("dashboard")?.click();
    nav("settings")?.click();
    expect(api.engineStatus).toHaveBeenCalledOnce();
    expect(page("settings")?.hidden).toBe(false);
  });

  describe("repository images", () => {
    const imageInput = (repository: string) =>
      root.querySelector<HTMLInputElement>(`[data-image-for="${repository}"]`);
    const submit = (repository: string) => imageInput(repository)?.form?.requestSubmit();

    beforeEach(() => {
      api.state.links = [{ installationId: 5, repositories: ["octo/one", "octo/two"] }];
      api.state.repositoryImages = { "octo/two": "node:22" };
    });

    it("shows each repository's image, with the default as placeholder", async () => {
      await mountDashboard(root, api);

      expect(imageInput("octo/one")?.value).toBe("");
      expect(imageInput("octo/one")?.placeholder).toBe("ghcr.io/catthehacker/ubuntu:act-24.04");
      expect(imageInput("octo/two")?.value).toBe("node:22");
    });

    it("suggests the catthehacker images", async () => {
      await mountDashboard(root, api);

      const options = [...root.querySelectorAll("datalist option")].map((o) =>
        o.getAttribute("value"),
      );
      expect(options).toEqual(api.state.suggestedImages);
      expect(imageInput("octo/one")?.getAttribute("list")).toBe(root.querySelector("datalist")?.id);
    });

    it("saves a repository's image", async () => {
      await mountDashboard(root, api);
      const input = imageInput("octo/one");
      if (input) input.value = "ghcr.io/catthehacker/ubuntu:full-24.04";

      submit("octo/one");
      await flush();

      expect(api.setRepositoryImage).toHaveBeenCalledWith(
        "octo/one",
        "ghcr.io/catthehacker/ubuntu:full-24.04",
      );
    });

    it("clears a repository's image back to the default", async () => {
      await mountDashboard(root, api);
      const input = imageInput("octo/two");
      if (input) input.value = "  ";

      submit("octo/two");
      await flush();

      expect(api.setRepositoryImage).toHaveBeenCalledWith("octo/two", null);
      expect(imageInput("octo/two")?.value).toBe("");
    });

    it("shows a refused image", async () => {
      api.setRepositoryImage.mockRejectedValueOnce('"bad image" is not an image reference');
      await mountDashboard(root, api);

      submit("octo/one");
      await flush();

      expect(text("[data-error]")).toBe('"bad image" is not an image reference');
    });
  });
});
