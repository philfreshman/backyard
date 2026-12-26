import type {
    CacheGroup,
    CacheGroupSize,
    CacheSizes,
    ClearedCaches,
    EngineApi,
    EngineChoice,
    EngineHealth,
    EngineStatus,
    ImageCache,
} from "../../api";
import { element, required } from "../../shared/dom";
import { oneAtATime } from "../../shared/one-at-a-time";
import { mountCatalogue } from "./image-catalogue";

/** Renders the container engine settings into `root`. */
export async function mountEngineSettings(root: HTMLElement, api: EngineApi): Promise<void> {
    const initial = await api.engineStatus();
    root.replaceChildren(layout());

    const options = required(root, "[data-engine-options]");
    const socketForm = required(root, "[data-socket-form]") as HTMLFormElement;
    const socketPath = required(root, "[data-socket-path]") as HTMLInputElement;
    const error = required(root, "[data-settings-error]");

    const refreshImages = mountImages(root, api);
    const show = (status: EngineStatus) => {
        error.hidden = true;
        options.replaceChildren(...engineOptions(status, choose));
        if (status.choice.mode === "socket") socketPath.value = status.choice.path;
        required(root, "[data-engine-socket]").textContent = status.socket ?? "None";
        const health = required(root, "[data-engine-health]");
        health.textContent = healthLabel(status.health);
        health.dataset.state = status.health.state;
        // Every engine has its own images.
        refreshImages();
    };
    const showError = (message: unknown) => {
        error.textContent = String(message);
        error.hidden = false;
    };
    const choose = (choice: EngineChoice) => {
        api.setEngine(choice).then(show, showError);
    };

    socketForm.addEventListener("submit", (event) => {
        event.preventDefault();
        choose({ mode: "socket", path: socketPath.value.trim() });
    });
    required(root, "[data-check-engine]").addEventListener("click", () => {
        api.engineStatus().then(show, showError);
    });
    show(initial);
    await api.onImagesChanged(refreshImages);
    await mountCaches(root, api);
}

/** The images to choose from, and those that take up space. Returns how to look at the engine again. */
function mountImages(root: HTMLElement, api: EngineApi): () => void {
    const refreshCatalogue = mountCatalogue(required(root, "[data-catalogue]"), api);
    const refreshDownloaded = mountDownloadedImages(root, api, () => refreshCatalogue());
    return () => {
        refreshCatalogue();
        refreshDownloaded();
    };
}

/** What Backyard downloaded, how much space it takes, and pruning. */
function mountDownloadedImages(root: HTMLElement, api: EngineApi, pruned: () => void): () => void {
    const list = required(root, "[data-images]");
    const total = required(root, "[data-images-total]");
    const note = required(root, "[data-images-note]");

    const show = (cache: ImageCache) => {
        list.replaceChildren(...cache.images.map(imageRow));
        total.textContent =
            cache.images.length === 0
                ? "Nothing downloaded"
                : `${cache.images.length} ${cache.images.length === 1 ? "image" : "images"} · up to ${formatBytes(cache.totalSize)} on disk`;
    };
    const showError = (error: unknown) => {
        list.replaceChildren();
        total.textContent = `Could not read images: ${String(error)}`;
    };
    // An outdated answer can be about another engine.
    const refresh = oneAtATime((isOutdated) =>
        api.imageCache().then(
            (cache) => isOutdated() || show(cache),
            (error: unknown) => isOutdated() || showError(error),
        ),
    );

    required(root, "[data-prune-images]").addEventListener("click", () => {
        api.pruneImages().then(
            ({ spaceReclaimed }) => {
                note.textContent = `Freed ${formatBytes(spaceReclaimed)}`;
                refresh();
                pruned();
            },
            (error: unknown) => {
                note.textContent = `Could not prune: ${String(error)}`;
            },
        );
    });
    return refresh;
}

/** The repositories' cache volumes: their size, and clearing them. */
async function mountCaches(root: HTMLElement, api: EngineApi): Promise<void> {
    const note = required(root, "[data-caches-note]");
    const size = (group: CacheGroup) => required(root, `[data-cache="${group}"] [data-cache-size]`);

    const show = (sizes: CacheSizes) => {
        size("tools").textContent = cacheSizeLabel(sizes.tools);
        size("gitAndPackages").textContent = cacheSizeLabel(sizes.gitAndPackages);
    };
    const refresh = () =>
        api.cacheSizes().then(show, (error: unknown) => {
            note.textContent = `Could not read caches: ${String(error)}`;
        });

    for (const group of ["tools", "gitAndPackages"] as const) {
        required(root, `[data-cache="${group}"] button`).addEventListener("click", () => {
            api.clearCache(group).then(
                (cleared) => {
                    note.textContent = clearedLabel(cleared);
                    return refresh();
                },
                (error: unknown) => {
                    note.textContent = `Could not clear: ${String(error)}`;
                },
            );
        });
    }
    await api.onCachesChanged(() => {
        refresh();
    });
    refresh();
}

export function cacheSizeLabel({ volumes, size }: CacheGroupSize): string {
    if (volumes === 0) return "Empty";
    return size === null ? "Size unknown" : formatBytes(size);
}

export function clearedLabel({ removed, inUse }: ClearedCaches): string {
    if (inUse === 0) return removed === 0 ? "Nothing to clear" : "Cleared";
    const busy = inUse === 1 ? "1 cache is" : `${inUse} caches are`;
    return `Cleared what no job uses; ${busy} in use by a running job and stayed`;
}

function imageRow(image: ImageCache["images"][number]): HTMLElement {
    const row = element("li", "image");
    row.dataset.image = "";
    const name = image.tags.length > 0 ? image.tags.join(", ") : `Untagged ${image.id}`;
    row.append(
        element("span", "image-name", name),
        element("span", "hint", formatBytes(image.size)),
    );
    return row;
}

/** Bytes in decimal units, as engines and Finder report them. */
export function formatBytes(bytes: number): string {
    const units = ["B", "kB", "MB", "GB", "TB"];
    let value = bytes;
    let unit = 0;
    while (value >= 1000 && unit < units.length - 1) {
        value /= 1000;
        unit++;
    }
    return unit === 0 ? `${value} B` : `${value.toFixed(1)} ${units[unit]}`;
}

export function healthLabel(health: EngineHealth): string {
    return health.state === "healthy"
        ? `Connected · ${health.product} ${health.version} (API ${health.apiVersion})`
        : `Not reachable: ${health.error}`;
}

function layout(): DocumentFragment {
    const template = document.createElement("template");
    template.innerHTML = `
    <section class="card">
      <h2>Container engine</h2>
      <p class="hint">Jobs run in containers on a Docker-compatible engine.</p>
      <div class="options" data-engine-options></div>
      <form class="socket-form" data-socket-form>
        <label class="hint" for="socket-path">Socket path</label>
        <input id="socket-path" type="text" spellcheck="false" placeholder="/var/run/docker.sock" data-socket-path />
        <button class="secondary" type="submit">Use this socket</button>
      </form>
      <dl class="engine-state">
        <dt class="hint">In use</dt>
        <dd><code data-engine-socket></code></dd>
        <dt class="hint">Health</dt>
        <dd class="health" data-engine-health></dd>
      </dl>
      <p class="error" role="alert" data-settings-error hidden></p>
      <button class="secondary" type="button" data-check-engine>Check again</button>
    </section>
    <section class="card">
      <h2>Images</h2>
      <p class="hint">A job runs in an image: a small Linux system with tools. Jobs use the first one unless you choose another. An image is downloaded once, and takes more space once it is unpacked.</p>
      <div class="catalogue" data-catalogue></div>
    </section>
    <section class="card">
      <h2>Downloaded by Backyard</h2>
      <p class="hint">Every image that Backyard downloaded on this engine, also for jobs. Your own images are not listed, and Backyard never removes them.</p>
      <p class="hint" data-images-total></p>
      <ul class="images" data-images></ul>
      <div class="actions">
        <button class="secondary" type="button" data-prune-images>Prune unused</button>
        <span class="hint" data-images-note></span>
      </div>
    </section>
    <section class="card">
      <h2>Cache</h2>
      <p class="hint">Each repository keeps its own caches between jobs, so tools, packages and checkouts are not downloaded again.</p>
      <ul class="images">
        <li class="image" data-cache="tools">
          <span class="image-name">Tool cache <code>/opt/hostedtoolcache</code></span>
          <span class="hint" data-cache-size></span>
          <button class="secondary" type="button">Clear</button>
        </li>
        <li class="image" data-cache="gitAndPackages">
          <span class="image-name">Git and package caches</span>
          <span class="hint" data-cache-size></span>
          <button class="secondary" type="button">Clear</button>
        </li>
      </ul>
      <p class="hint" data-caches-note></p>
    </section>`;
    return template.content;
}

function engineOptions(
    status: EngineStatus,
    choose: (choice: EngineChoice) => void,
): HTMLElement[] {
    const { choice } = status;
    const rows = [
        option("auto", "Automatic", "First engine found", choice.mode === "auto", false, () =>
            choose({ mode: "auto" }),
        ),
        ...status.engines.map((engine) => {
            const row = option(
                engine.kind,
                engine.label,
                engine.socket ? "Detected" : "Not found",
                choice.mode === "engine" && choice.kind === engine.kind,
                engine.socket === null,
                () => choose({ mode: "engine", kind: engine.kind }),
            );
            row.dataset.engine = engine.kind;
            return row;
        }),
    ];
    // Picking "Custom socket" waits for a path; the form below saves it.
    rows.push(
        option(
            "socket",
            "Custom socket",
            "Set a path below",
            choice.mode === "socket",
            false,
            () => {},
        ),
    );
    return rows;
}

function option(
    value: string,
    label: string,
    hint: string,
    checked: boolean,
    disabled: boolean,
    onPick: () => void,
): HTMLElement {
    const row = element("label", "option");
    const input = element("input", "");
    input.type = "radio";
    input.name = "engine";
    input.value = value;
    input.checked = checked;
    input.disabled = disabled;
    input.addEventListener("change", () => {
        if (input.checked) onPick();
    });
    row.append(input, element("span", "", label), element("span", "hint", hint));
    return row;
}
