// @vitest-environment happy-dom
import { beforeEach, describe, expect, it, vi } from "vitest";
import type {
    CachedImage,
    CacheGroup,
    CacheSizes,
    EngineApi,
    EngineChoice,
    EngineStatus,
    ImageCache,
    ImageDeletion,
    ImageUpdate,
    TightDownload,
} from "../src/api";
import { cacheSizeLabel, clearedLabel } from "../src/features/settings/caches";
import { type EngineSettings, mountEngineSettings } from "../src/features/settings/engine-settings";
import { SettingsPage } from "../src/features/settings/settings-page";
import { formatBytes } from "../src/shared/format-bytes";
import { ADDED_IMAGE, FakeImages } from "./support/images";
import { FakeNotifications } from "./support/notifications";
import { problemReportApi } from "./support/problem-report";
import { pullRequestApi } from "./support/pull-requests";
import { FakeSavedLogs } from "./support/saved-logs";
import { FakeSpaceLimit, GB, usage } from "./support/space-limit";
import { FakeUpdates } from "./support/updates";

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

const NO_IMAGES: ImageCache = { images: [], totalSize: 0, keptDays: 90 };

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
                chosenFor: ["octo/api", "octo/web"],
                ranFor: ["octo/docs"],
                lastUsed: Date.UTC(2026, 11, 24, 12),
            },
            {
                id: "sha256:b",
                tags: [],
                size: 2_000_000,
                chosenFor: [],
                ranFor: [],
                lastUsed: null,
            },
        ],
        totalSize: 1_252_000_000,
        keptDays: 90,
    };
    imageCache = vi.fn(async () => structuredClone(this.cache));
    pruneImages = vi.fn(async () => {
        this.cache = NO_IMAGES;
        return { spaceReclaimed: 1_252_000_000 };
    });
    deleteImage = vi.fn(async (id: string): Promise<ImageDeletion> => {
        const images = this.cache.images.filter((image) => image.id !== id);
        this.cache = { ...this.cache, images };
        return { name: "deleted", spaceReclaimed: 1_250_000_000 };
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

describe("the settings page", () => {
    const pageWith = (space: FakeSpaceLimit) => {
        const wholeApi = {
            ...pullRequestApi(),
            ...problemReportApi(),
            ...new FakeUpdates().api,
            ...new FakeNotifications().api,
            ...new FakeSavedLogs().api,
            onWindowShown: async () => {},
        };
        return new SettingsPage(root, Object.assign(api, wholeApi, space.api), () => []);
    };

    it("asks no more about a download once the user set another maximum", async () => {
        const space = new FakeSpaceLimit();
        space.limit = { ...space.limit, maximum: 20 * GB };
        space.api.tightDownload.mockResolvedValue({
            used: 45 * GB,
            estimate: 2 * GB,
            maximum: 20 * GB,
        });
        pageWith(space).setShown(true);
        await flush();
        const questions = () => root.querySelectorAll(".tight-download:not([hidden])");
        root.querySelector<HTMLElement>('[data-catalogue-image="python:3"] button')?.click();
        await flush();
        expect(questions()).toHaveLength(1);

        const maximum = root.querySelector<HTMLSelectElement>("[data-space-limit] select")!;
        maximum.value = "";
        maximum.dispatchEvent(new Event("change"));
        await flush();

        expect(questions()).toHaveLength(0);
    });

    it("measures the space once it is shown, and again after a change", async () => {
        const space = new FakeSpaceLimit();
        const page = pageWith(space);
        await page.listen();
        const used = () => text("[data-space-limit] [role=status]");
        await flush();
        expect(used()).toBe("");

        page.setShown(true);
        await flush();
        expect(used()).toBe("Backyard's images and caches take up to 45.0 GB.");

        space.limit = { ...space.limit, usage: usage({ used: 12 * GB }) };
        space.tellChangeOf("caches");
        await flush();
        expect(used()).toBe("Backyard's images and caches take up to 12.0 GB.");
    });
});

describe("engine settings", () => {
    it("lists automatic, every known engine and a custom socket", async () => {
        await mountEngineSettings(root, api, () => true);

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
        await mountEngineSettings(root, api, () => true);

        expect(radio("colima")?.disabled).toBe(true);
        expect(text('[data-engine="colima"]')).toMatch(/Not found/);
        expect(text('[data-engine="orbstack"]')).toMatch(/Detected/);
    });

    it("shows the socket in use and the engine's health", async () => {
        await mountEngineSettings(root, api, () => true);

        expect(text("[data-engine-socket]")).toBe("/Users/me/.orbstack/run/docker.sock");
        expect(text("[data-engine-health]")).toBe("Connected · OrbStack 27.3.1 (API 1.47)");
        expect(root.querySelector("[data-engine-health]")?.getAttribute("data-state")).toBe(
            "healthy",
        );
    });

    it("switches to an engine when it is picked", async () => {
        await mountEngineSettings(root, api, () => true);

        const docker = radio("docker-desktop");
        if (docker) docker.checked = true;
        docker?.dispatchEvent(new Event("change"));
        await flush();

        expect(api.setEngine).toHaveBeenCalledWith({ mode: "engine", kind: "docker-desktop" });
        expect(text("[data-engine-socket]")).toBe("/Users/me/.docker/run/docker.sock");
    });

    it("saves a custom socket path", async () => {
        await mountEngineSettings(root, api, () => true);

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

        await mountEngineSettings(root, api, () => true);

        expect(radio("socket")?.checked).toBe(true);
        expect(root.querySelector<HTMLInputElement>("[data-socket-path]")?.value).toBe(
            "/tmp/podman.sock",
        );
    });

    it("explains an unreachable engine", async () => {
        api.choice = { mode: "engine", kind: "colima" };

        await mountEngineSettings(root, api, () => true);

        expect(text("[data-engine-health]")).toBe(
            "Not reachable: Colima was not found on this machine",
        );
        expect(text("[data-engine-socket]")).toBe("None");
    });

    it("checks the engine again on request", async () => {
        await mountEngineSettings(root, api, () => true);

        [...root.querySelectorAll("button")].find((b) => b.textContent === "Check again")?.click();
        await flush();

        expect(api.engineStatus).toHaveBeenCalledTimes(2);
    });

    it("offers to update images at night", async () => {
        api.isUpdatedAtNight = true;
        await mountEngineSettings(root, api, () => true);
        await flush();

        const checkbox = root.querySelector<HTMLInputElement>("#automatic-image-updates");
        expect(checkbox?.checked).toBe(true);
    });

    describe("images", () => {
        const imageRows = () =>
            [...root.querySelectorAll("[data-image]")].map((row) =>
                [...row.querySelectorAll(".image-name, .hint")].map((line) => line.textContent),
            );
        const deleteButton = (image: string) =>
            root.querySelector<HTMLButtonElement>(`[aria-label="Delete ${image}"]`);
        const DEFAULT_IMAGE = "ghcr.io/catthehacker/ubuntu:act-24.04";
        const mounted = async () => {
            const { refreshImages } = await mountEngineSettings(root, api, () => true);
            await flush();
            return refreshImages;
        };

        it("lists cached images with their size and the total", async () => {
            await mountEngineSettings(root, api, () => true);
            await flush();

            expect(imageRows()).toEqual([
                [
                    "ghcr.io/catthehacker/ubuntu:act-24.04",
                    "1.3 GB · Last used 24 Dec 2026",
                    "The image for octo/api and octo/web",
                    "Jobs of octo/docs ran in it in the last 90 days",
                ],
                [
                    "Untagged sha256:b",
                    "2.0 MB · No use recorded yet",
                    "No repository is known to use it",
                ],
            ]);
            expect(text("[data-images-total]")).toBe("2 images · up to 1.3 GB on disk");
        });

        it("deletes one image and leaves the others", async () => {
            await mounted();

            deleteButton(DEFAULT_IMAGE)?.click();
            await flush();

            expect(api.deleteImage).toHaveBeenCalledExactlyOnceWith("sha256:a");
            expect(imageRows().map(([name]) => name)).toEqual(["Untagged sha256:b"]);
            expect(text("[data-images-note]")).toBe(`Deleted ${DEFAULT_IMAGE}. Freed up to 1.3 GB`);
            // It can be downloaded again.
            expect(api.imageCatalogue).toHaveBeenCalledTimes(2);
        });

        it("says which job uses an image that can't be deleted", async () => {
            await mounted();
            const jobs = [{ name: "test", repository: "octo/api" }];
            api.deleteImage.mockResolvedValueOnce({ name: "usedByJobs", jobs });

            deleteButton(DEFAULT_IMAGE)?.click();
            await flush();

            expect(imageRows()).toHaveLength(2);
            expect(text("[data-images-note]")).toBe(
                `Can't delete ${DEFAULT_IMAGE}: the job "test" of octo/api is using it`,
            );
            expect(root.querySelector("[data-images-note]")?.getAttribute("role")).toBe("status");
        });

        it("says why an image could not be deleted, and lets the user try again", async () => {
            await mounted();
            api.deleteImage.mockRejectedValueOnce("no container engine found");

            deleteButton(DEFAULT_IMAGE)?.click();
            await flush();
            expect(text("[data-images-note]")).toBe(
                `Could not delete ${DEFAULT_IMAGE}: no container engine found`,
            );

            deleteButton(DEFAULT_IMAGE)?.click();
            // A screen reader reads the next answer also if it is the same.
            expect(text("[data-images-note]")).toBe("");
            await flush();
            expect(imageRows()).toHaveLength(1);
        });

        it("deletes an image only once, and keeps the focus on its button meanwhile", async () => {
            await mounted();
            let answer = (_: ImageDeletion) => {};
            api.deleteImage.mockImplementationOnce(
                () => new Promise((resolve) => (answer = resolve)),
            );
            const button = deleteButton(DEFAULT_IMAGE);
            button?.focus();
            button?.click();
            button?.click();
            // News of another image comes in between.
            const added = { ...api.cache.images[0], id: "sha256:c", tags: ["ruby:4"] };
            api.cache.images = [added as CachedImage, ...api.cache.images];
            api.imagesListener?.();
            await flush();

            expect(api.deleteImage).toHaveBeenCalledOnce();
            expect(button?.getAttribute("aria-disabled")).toBe("true");
            expect(imageRows().map(([name]) => name)).toEqual([
                "ruby:4",
                DEFAULT_IMAGE,
                "Untagged sha256:b",
            ]);
            expect(document.activeElement).toBe(button);

            answer({ name: "kept" });
            await flush();
            expect(button?.getAttribute("aria-disabled")).toBe("false");
            expect(document.activeElement).toBe(button);
        });

        it("leaves a row alone that is in its place, since a move takes the focus away", async () => {
            const refreshImages = await mounted();
            const list = root.querySelector("[data-images]") as HTMLElement;
            const moves = vi.spyOn(list, "insertBefore");

            refreshImages();
            await flush();

            expect(imageRows()).toHaveLength(2);
            expect(moves).not.toHaveBeenCalled();
        });

        it("moves the focus to the list when the image is gone", async () => {
            await mounted();
            const button = deleteButton(DEFAULT_IMAGE);
            button?.focus();
            button?.click();
            await flush();

            expect(document.activeElement).toBe(root.querySelector("[data-images]"));
        });

        it("says that a workflow can name another image, and that images share parts", async () => {
            await mounted();

            const card = root.querySelector("[data-images]")?.parentElement?.textContent;
            expect(card).toContain("An image that a workflow file names is used instead");
            expect(card).toContain("deleting one can free less than its size");
        });

        it("looks at the images again on request", async () => {
            const refreshImages = await mounted();
            api.cache = NO_IMAGES;

            refreshImages();
            await flush();

            expect(imageRows()).toEqual([]);
        });

        const updateButton = () =>
            root.querySelector<HTMLButtonElement>(`[aria-label="Update ${DEFAULT_IMAGE}"]`);
        const hasUpdate = (state: ImageUpdate["state"]) => {
            // An engine can leave out the kind of hash.
            api.updates = [{ id: "a", reference: DEFAULT_IMAGE, state }];
        };
        const lines = () => imageRows()[0] ?? [];

        it("says which image has an update, and offers it", async () => {
            hasUpdate("available");
            await mounted();

            expect(lines()).toContain("Update available");
            expect(updateButton()?.hidden).toBe(false);
            const catalogue = text(`[data-catalogue-image="${DEFAULT_IMAGE}"] .hint`);
            expect(catalogue).toBe("Ready to use · Update available");
            const untagged = imageRows()[1]?.join();
            expect(untagged).not.toContain("pdate");
        });

        it("offers no update for an image that has none", async () => {
            hasUpdate("current");
            await mounted();

            expect(lines().join()).not.toContain("pdate");
            expect(updateButton()?.hidden).toBe(true);
        });

        it("says when nobody could tell whether there is an update", async () => {
            hasUpdate("unknown");
            await mounted();

            expect(lines()).toContain("Could not check for updates");
            expect(updateButton()?.hidden).toBe(true);
        });

        it("shows an image that is outdated under one of its names as outdated", async () => {
            const id = "sha256:a";
            api.updates = [
                { id, reference: "octo/a:1", state: "unknown" },
                { id, reference: "octo/a:2", state: "available" },
                { id, reference: "octo/a:3", state: "current" },
            ];
            await mounted();

            expect(lines()).toContain("Update available");
        });

        it("updates an image only once, and looks again afterwards", async () => {
            hasUpdate("available");
            await mounted();
            let end = (_: boolean) => {};
            api.updateImage.mockImplementationOnce(() => new Promise((resolve) => (end = resolve)));
            updateButton()?.focus();
            updateButton()?.click();
            updateButton()?.click();
            await flush();

            expect(api.updateImage).toHaveBeenCalledExactlyOnceWith("sha256:a");
            expect(updateButton()?.textContent).toBe("Updating…");
            expect(updateButton()?.getAttribute("aria-disabled")).toBe("true");

            const newer = { ...api.cache.images[0], id: "sha256:c" } as CachedImage;
            api.cache.images = [newer];
            api.updates = [{ id: "sha256:c", reference: DEFAULT_IMAGE, state: "current" }];
            end(true);
            await flush();

            expect(text("[data-images-note]")).toBe(`Updated ${DEFAULT_IMAGE}`);
            expect(imageRows()).toHaveLength(1);
            expect(lines().join()).not.toContain("pdate");
            expect(document.activeElement).toBe(root.querySelector("[data-images]"));
        });

        it("asks before an update that may not fit below the maximum", async () => {
            hasUpdate("available");
            api.tight = { used: 19_000_000_000, estimate: 2_270_000_000, maximum: 20_000_000_000 };
            await mounted();
            const question = () => root.querySelector(".tight-download:not([hidden])");
            const press = async (label: string) => {
                const buttons = [...root.querySelectorAll("button")];
                buttons.find(({ textContent }) => textContent === label)?.click();
                await flush();
            };

            await press("Update");
            expect(api.tightDownload).toHaveBeenLastCalledWith([DEFAULT_IMAGE]);
            expect(question()?.textContent).toContain("about 2.3 GB once it is unpacked");
            expect(question()?.textContent).toContain(
                "This image can go too, because an update doesn't count as a use.",
            );
            await press("Don't update");
            expect(question()).toBeNull();
            expect(api.updateImage).not.toHaveBeenCalled();
            expect(document.activeElement).toBe(updateButton());

            await press("Update");
            api.updateImage.mockImplementationOnce(() => new Promise(() => {}));
            await press("Update anyway");
            expect(question()).toBeNull();
            expect(api.updateImage).toHaveBeenCalledExactlyOnceWith("sha256:a");
            expect(updateButton()?.textContent).toBe("Updating…");
        });

        describe("the question before an update", () => {
            const TIGHT = { used: 19 * GB, estimate: 2 * GB, maximum: 20 * GB };
            const question = () => root.querySelector(".tight-download:not([hidden])");
            const answerLater = () => {
                let answer = (_: TightDownload | null) => {};
                const late = new Promise<TightDownload | null>((resolve) => (answer = resolve));
                api.tightDownload.mockReturnValueOnce(late);
                return answer;
            };
            let settings: EngineSettings;

            beforeEach(async () => {
                hasUpdate("available");
                api.tight = TIGHT;
                settings = await mountEngineSettings(root, api, () => true);
                await flush();
            });

            it("stays while other images change", async () => {
                updateButton()?.click();
                await flush();

                settings.refreshImages();
                await flush();

                expect(question()).not.toBeNull();
            });

            it("is not there while the app looks again", async () => {
                updateButton()?.click();
                await flush();
                const answer = answerLater();

                updateButton()?.click();
                await flush();
                expect(question()).toBeNull();
                answer(TIGHT);
                await flush();

                expect(question()).not.toBeNull();
            });

            it("goes once the maximum is another one", async () => {
                updateButton()?.click();
                await flush();

                settings.maximumChanged();

                expect(question()).toBeNull();
            });

            it("is about the maximum that the user set meanwhile", async () => {
                const answer = answerLater();
                updateButton()?.click();
                api.tight = { ...TIGHT, maximum: 50 * GB };

                settings.maximumChanged();
                answer(null);
                await flush();

                expect(question()?.textContent).toContain("your maximum is 50 GB");
                expect(api.updateImage).not.toHaveBeenCalled();
            });

            it("isn't asked if the image is gone by the time of the answer", async () => {
                const answer = answerLater();
                updateButton()?.click();
                deleteButton(DEFAULT_IMAGE)?.click();
                await flush();

                answer(null);
                await flush();

                expect(question()).toBeNull();
                expect(api.updateImage).not.toHaveBeenCalled();
            });
        });

        describe("an update that is no longer offered", () => {
            const TIGHT = { used: 19 * GB, estimate: 2 * GB, maximum: 20 * GB };
            const question = () => root.querySelector(".tight-download:not([hidden])");
            const isUpdatedMeanwhile = async () => {
                api.updates = [];
                api.imagesListener?.();
                await flush();
            };

            beforeEach(async () => {
                hasUpdate("available");
                await mounted();
            });

            it("is no longer asked about", async () => {
                api.tight = TIGHT;
                updateButton()?.click();
                await flush();
                expect(question()).not.toBeNull();

                await isUpdatedMeanwhile();

                expect(question()).toBeNull();
            });

            it.each([TIGHT, null])("is not updated after a late answer: %o", async (tight) => {
                let answer = (_: TightDownload | null) => {};
                const late = new Promise<TightDownload | null>((resolve) => (answer = resolve));
                api.tightDownload.mockReturnValueOnce(late);
                updateButton()?.click();
                await isUpdatedMeanwhile();

                answer(tight);
                await flush();

                expect(question()).toBeNull();
                expect(updateButton()?.hidden).toBe(true);
                expect(api.updateImage).not.toHaveBeenCalled();
            });
        });

        it("says why an update failed, and lets the user try again", async () => {
            hasUpdate("available");
            await mounted();
            api.updateImage.mockRejectedValueOnce("no route to host");

            updateButton()?.click();
            await flush();

            expect(text("[data-images-note]")).toBe(
                `Could not update ${DEFAULT_IMAGE}: no route to host`,
            );
            expect(updateButton()?.textContent).toBe("Update");
            expect(updateButton()?.getAttribute("aria-disabled")).toBe("false");
        });

        it("says so when there was nothing to update any more", async () => {
            hasUpdate("available");
            await mounted();
            api.updateImage.mockResolvedValueOnce(false);

            updateButton()?.click();
            await flush();

            expect(text("[data-images-note]")).toBe(`Nothing to update for ${DEFAULT_IMAGE} now`);
        });

        it("forgets the updates of the engine before", async () => {
            hasUpdate("available");
            await mounted();
            api.imageUpdates.mockImplementationOnce(() => new Promise(() => {}));
            radio("docker-desktop")?.click();
            await flush();

            expect(lines().join()).not.toContain("pdate");
        });

        it("does not show an answer of the engine before that comes late", async () => {
            const refreshImages = await mounted();
            hasUpdate("available");
            let answer = (_: ImageUpdate[]) => {};
            api.imageUpdates.mockImplementationOnce(
                () => new Promise((resolve) => (answer = resolve)),
            );
            refreshImages();
            await flush();
            radio("docker-desktop")?.click();
            await flush();

            api.imageUpdates.mockImplementationOnce(() => new Promise(() => {}));
            answer(api.updates);
            await flush();

            expect(api.imageUpdates).toHaveBeenCalledTimes(3);
            expect(lines().join()).not.toContain("pdate");
        });

        it("shows no old updates when nobody can look for them", async () => {
            hasUpdate("available");
            const refreshImages = await mounted();
            api.imageUpdates.mockRejectedValueOnce("no container engine found");

            refreshImages();
            await flush();

            expect(lines().join()).not.toContain("pdate");
        });

        it("prunes unused images and shows what was freed", async () => {
            await mountEngineSettings(root, api, () => true);
            await flush();

            [...root.querySelectorAll("button")]
                .find((b) => b.textContent === "Prune unused")
                ?.click();
            await flush();

            expect(api.pruneImages).toHaveBeenCalledOnce();
            expect(text("[data-images-total]")).toBe("Nothing downloaded");
            expect(text("[data-images-note]")).toBe("Freed up to 1.3 GB");
        });

        it("refreshes when an approved run pulled an image", async () => {
            await mountEngineSettings(root, api, () => true);
            await flush();

            api.cache = NO_IMAGES;
            api.imagesListener?.();
            await flush();

            expect(text("[data-images-total]")).toBe("Nothing downloaded");
        });

        it("lists an image that the user adds", async () => {
            await mountEngineSettings(root, api, () => true);
            const input = root.querySelector<HTMLInputElement>("#add-image");
            if (input) input.value = "octo/ci:1";
            root.querySelector<HTMLButtonElement>("[data-check-image]")?.click();
            expect(api.addImage).toHaveBeenCalledExactlyOnceWith("octo/ci:1");

            api.catalogue.images.push(ADDED_IMAGE);
            api.imagesListener?.();
            await flush();

            expect(root.querySelector('[data-catalogue-image="octo/ci:1"]')).not.toBeNull();
        });

        it("looks at the images of the engine that was picked", async () => {
            await mountEngineSettings(root, api, () => true);
            await flush();
            const python = () => text('[data-catalogue-image="python:3"] .hint');
            expect(python()).toBe("Not downloaded · about 410 MB");

            api.setPresence("python:3", "foreign");
            api.cache = NO_IMAGES;
            radio("docker-desktop")?.click();
            await flush();

            expect(python()).toMatch(/^Ready to use/);
            expect(text("[data-images-total]")).toBe("Nothing downloaded");
        });

        it("does not show the images of the engine before", async () => {
            await mountEngineSettings(root, api, () => true);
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
            answer(NO_IMAGES);
            await flush();

            expect(text("[data-images-total]")).toBe(total);
        });

        it("offers a pruned image for download again", async () => {
            await mountEngineSettings(root, api, () => true);
            await flush();

            api.setPresence("ghcr.io/catthehacker/ubuntu:act-24.04", "missing");
            root.querySelector<HTMLButtonElement>("[data-prune-images]")?.click();
            await flush();

            expect(
                text('[data-catalogue-image="ghcr.io/catthehacker/ubuntu:act-24.04"] .hint'),
            ).toBe("Not downloaded · about 570 MB");
        });

        it("explains when the images can't be read, and lists none that may be gone", async () => {
            const refreshImages = await mounted();
            expect(imageRows()).toHaveLength(2);
            api.imageCache.mockRejectedValueOnce("no container engine found");

            refreshImages();
            await flush();

            expect(text("[data-images-total]")).toBe(
                "Could not read images: no container engine found",
            );
            expect(imageRows()).toEqual([]);
        });
    });
});

describe("caches", () => {
    const size = (group: string) => text(`[data-cache="${group}"] [data-cache-size]`);
    const clear = (group: string) =>
        root.querySelector<HTMLButtonElement>(`[data-cache="${group}"] button`)?.click();

    it("shows the size of the tool cache and of the git and package caches", async () => {
        await mountEngineSettings(root, api, () => true);
        await flush();

        expect(size("tools")).toBe("900.0 MB");
        expect(size("gitAndPackages")).toBe("45.0 MB");
    });

    it("clears one group and shows the new size", async () => {
        await mountEngineSettings(root, api, () => true);
        await flush();

        clear("tools");
        await flush();

        expect(api.clearCache).toHaveBeenCalledWith("tools");
        expect(size("tools")).toBe("Empty");
        expect(size("gitAndPackages")).toBe("45.0 MB");
        expect(text("[data-caches-note]")).toBe("Cleared");
    });

    it("refreshes when a job ended", async () => {
        await mountEngineSettings(root, api, () => true);
        await flush();

        api.caches.gitAndPackages = { volumes: 3, size: 60_000_000 };
        api.cachesListener?.();
        await flush();

        expect(size("gitAndPackages")).toBe("60.0 MB");
    });

    it("explains when clearing fails", async () => {
        api.clearCache.mockRejectedValueOnce("engine not reachable");
        await mountEngineSettings(root, api, () => true);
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
            "Cleared what no job uses; 1 cache is in use by a job and stayed",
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
