// @vitest-environment happy-dom
import { beforeEach, describe, expect, it, vi } from "vitest";
import type {
    CacheGroup,
    CacheSizes,
    EngineApi,
    EngineChoice,
    EngineStatus,
    ImageCache,
} from "../src/api";
import { cacheSizeLabel, clearedLabel } from "../src/features/settings/caches";
import { mountEngineSettings } from "../src/features/settings/engine-settings";
import { formatBytes } from "../src/shared/format-bytes";
import { FakeImages } from "./support/images";

const engines: EngineStatus["engines"] = [
    { kind: "orbstack", label: "OrbStack", socket: "/Users/me/.orbstack/run/docker.sock" },
    {
        kind: "docker-desktop",
        label: "Docker Desktop",
        socket: "/Users/me/.docker/run/docker.sock",
    },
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

class FakeEngineApi extends FakeImages implements EngineApi {
    choice: EngineChoice = { mode: "auto" };
    engineStatus = vi.fn(async () => statusFor(this.choice));
    setEngine = vi.fn(async (choice: EngineChoice) => {
        this.choice = choice;
        return statusFor(choice);
    });
    cache: ImageCache = {
        images: [
            {
                id: "sha256:a",
                tags: ["ghcr.io/catthehacker/ubuntu:act-24.04"],
                size: 1_250_000_000,
            },
            { id: "sha256:b", tags: [], size: 2_000_000 },
        ],
        totalSize: 1_252_000_000,
    };
    imageCache = vi.fn(async () => structuredClone(this.cache));
    pruneImages = vi.fn(async () => {
        this.cache = { images: [], totalSize: 0 };
        return { spaceReclaimed: 1_252_000_000 };
    });
    imagesListener?: () => void;
    async onImagesChanged(listener: () => void) {
        this.imagesListener = listener;
    }
    caches: CacheSizes = {
        tools: { volumes: 2, size: 900_000_000 },
        gitAndPackages: { volumes: 3, size: 45_000_000 },
    };
    cacheSizes = vi.fn(async () => structuredClone(this.caches));
    clearCache = vi.fn(async (group: CacheGroup) => {
        this.caches[group] = { volumes: 0, size: 0 };
        return { removed: 2, inUse: 0 };
    });
    cachesListener?: () => void;
    async onCachesChanged(listener: () => void) {
        this.cachesListener = listener;
    }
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
        expect(root.querySelector("[data-engine-health]")?.getAttribute("data-state")).toBe(
            "healthy",
        );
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

    describe("images", () => {
        const imageRows = () =>
            [...root.querySelectorAll("[data-image]")].map((row) => row.textContent?.trim());

        it("lists cached images with their size and the total", async () => {
            await mountEngineSettings(root, api);
            await flush();

            expect(imageRows()).toEqual([
                expect.stringMatching(/^ghcr\.io\/catthehacker\/ubuntu:act-24\.04\s*1\.3 GB$/),
                expect.stringMatching(/^Untagged sha256:b\s*2\.0 MB$/),
            ]);
            expect(text("[data-images-total]")).toBe("2 images · up to 1.3 GB on disk");
        });

        it("prunes unused images and shows what was freed", async () => {
            await mountEngineSettings(root, api);
            await flush();

            [...root.querySelectorAll("button")]
                .find((b) => b.textContent === "Prune unused")
                ?.click();
            await flush();

            expect(api.pruneImages).toHaveBeenCalledOnce();
            expect(text("[data-images-total]")).toBe("Nothing downloaded");
            expect(text("[data-images-note]")).toBe("Freed 1.3 GB");
        });

        it("refreshes when an approved run pulled an image", async () => {
            await mountEngineSettings(root, api);
            await flush();

            api.cache = { images: [], totalSize: 0 };
            api.imagesListener?.();
            await flush();

            expect(text("[data-images-total]")).toBe("Nothing downloaded");
        });

        it("looks at the images of the engine that was picked", async () => {
            await mountEngineSettings(root, api);
            await flush();
            const python = () => text('[data-catalogue-image="python:3"] .hint');
            expect(python()).toBe("Not downloaded · about 410 MB");

            api.setPresence("python:3", "foreign");
            api.cache = { images: [], totalSize: 0 };
            radio("docker-desktop")?.click();
            await flush();

            expect(python()).toMatch(/^Ready to use/);
            expect(text("[data-images-total]")).toBe("Nothing downloaded");
        });

        it("does not show the images of the engine before", async () => {
            await mountEngineSettings(root, api);
            await flush();
            const total = text("[data-images-total]");
            let answer = (_: ImageCache) => {};
            api.imageCache.mockImplementationOnce(
                () => new Promise((resolve) => (answer = resolve)),
            );
            api.imagesListener?.();
            await flush();

            // The user picks another engine, which takes its time.
            api.imageCache.mockImplementationOnce(() => new Promise(() => {}));
            radio("docker-desktop")?.click();
            await flush();
            answer({ images: [], totalSize: 0 });
            await flush();

            expect(text("[data-images-total]")).toBe(total);
        });

        it("offers a pruned image for download again", async () => {
            await mountEngineSettings(root, api);
            await flush();

            api.setPresence("ghcr.io/catthehacker/ubuntu:act-24.04", "missing");
            root.querySelector<HTMLButtonElement>("[data-prune-images]")?.click();
            await flush();

            expect(
                text('[data-catalogue-image="ghcr.io/catthehacker/ubuntu:act-24.04"] .hint'),
            ).toBe("Not downloaded · about 570 MB");
        });

        it("explains when the images can't be read", async () => {
            api.imageCache.mockRejectedValueOnce("no container engine found");

            await mountEngineSettings(root, api);
            await flush();

            expect(text("[data-images-total]")).toBe(
                "Could not read images: no container engine found",
            );
        });
    });
});

describe("caches", () => {
    const size = (group: string) => text(`[data-cache="${group}"] [data-cache-size]`);
    const clear = (group: string) =>
        root.querySelector<HTMLButtonElement>(`[data-cache="${group}"] button`)?.click();

    it("shows the size of the tool cache and of the git and package caches", async () => {
        await mountEngineSettings(root, api);
        await flush();

        expect(size("tools")).toBe("900.0 MB");
        expect(size("gitAndPackages")).toBe("45.0 MB");
    });

    it("clears one group and shows the new size", async () => {
        await mountEngineSettings(root, api);
        await flush();

        clear("tools");
        await flush();

        expect(api.clearCache).toHaveBeenCalledWith("tools");
        expect(size("tools")).toBe("Empty");
        expect(size("gitAndPackages")).toBe("45.0 MB");
        expect(text("[data-caches-note]")).toBe("Cleared");
    });

    it("refreshes when a job ended", async () => {
        await mountEngineSettings(root, api);
        await flush();

        api.caches.gitAndPackages = { volumes: 3, size: 60_000_000 };
        api.cachesListener?.();
        await flush();

        expect(size("gitAndPackages")).toBe("60.0 MB");
    });

    it("explains when clearing fails", async () => {
        api.clearCache.mockRejectedValueOnce("engine not reachable");
        await mountEngineSettings(root, api);
        await flush();

        clear("gitAndPackages");
        await flush();

        expect(text("[data-caches-note]")).toBe("Could not clear: engine not reachable");
    });

    it("labels sizes and clear results", () => {
        expect(cacheSizeLabel({ volumes: 0, size: 0 })).toBe("Empty");
        expect(cacheSizeLabel({ volumes: 2, size: null })).toBe("Size unknown");
        expect(clearedLabel({ removed: 0, inUse: 0 })).toBe("Nothing to clear");
        expect(clearedLabel({ removed: 1, inUse: 1 })).toBe(
            "Cleared what no job uses; 1 cache is in use by a running job and stayed",
        );
    });
});

describe("formatBytes", () => {
    it("uses decimal units", () => {
        expect(formatBytes(0)).toBe("0 B");
        expect(formatBytes(999)).toBe("999 B");
        expect(formatBytes(6_760_879)).toBe("6.8 MB");
        expect(formatBytes(1_252_000_000)).toBe("1.3 GB");
    });
});
