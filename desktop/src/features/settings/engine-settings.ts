import type { EngineApi, EngineChoice, EngineHealth, EngineStatus } from "../../api";
import { element, fromMarkup, required } from "../../shared/dom";
import { mountAddImage } from "./add-image";
import { mountCaches } from "./caches";
import { mountDownloadedImages } from "./downloaded-images";
import { mountCatalogue } from "./image-catalogue";
import { type ImageList, ImageUpdates } from "./image-updates";
import { nightlyUpdates } from "./nightly-updates";
import type { TightDownloadApi } from "./tight-download";

/** How the rest of the page tells the engine settings what happened. */
export interface EngineSettings {
    /** Looks at the images again. */
    refreshImages(): void;
    maximumChanged(): void;
}

/**
 * Renders the container engine settings into `root`.
 * `isVisible` tells whether someone can see them.
 */
export async function mountEngineSettings(
    root: HTMLElement,
    api: EngineApi & TightDownloadApi,
    isVisible: () => boolean,
): Promise<EngineSettings> {
    const initial = await api.engineStatus();
    root.replaceChildren(layout());

    const options = required(root, "[data-engine-options]");
    const socketForm = required(root, "[data-socket-form]") as HTMLFormElement;
    const socketPath = required(root, "[data-socket-path]") as HTMLInputElement;
    const error = required(root, "[data-settings-error]");

    const images = mountImages(root, api);
    required(root, "[data-nightly-updates]").replaceWith(nightlyUpdates(api));
    const updates = new ImageUpdates(api, isVisible, images);
    const refreshImages = () => {
        for (const list of images) list.refresh();
        updates.refresh();
    };
    const show = (status: EngineStatus) => {
        error.hidden = true;
        options.replaceChildren(...engineOptions(status, choose));
        if (status.choice.mode === "socket") socketPath.value = status.choice.path;
        required(root, "[data-engine-socket]").textContent = status.socket ?? "None";
        const health = required(root, "[data-engine-health]");
        health.textContent = healthLabel(status.health);
        health.dataset.state = status.health.state;
        // Every engine has its own images.
        updates.forget();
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
    return {
        refreshImages,
        maximumChanged: () => {
            for (const list of images) list.maximumChanged();
        },
    };
}

/** The images to choose from, and those that take up space. */
function mountImages(root: HTMLElement, api: EngineApi & TightDownloadApi): ImageList[] {
    mountAddImage(required(root, "[data-add-image]"), api);
    const catalogue = mountCatalogue(required(root, "[data-catalogue]"), api);
    const downloaded = mountDownloadedImages(root, api, () => catalogue.refresh());
    return [catalogue, downloaded];
}

function healthLabel(health: EngineHealth): string {
    return health.state === "healthy"
        ? `Connected · ${health.product} ${health.version} (API ${health.apiVersion})`
        : `Not reachable: ${health.error}`;
}

const layout = () =>
    fromMarkup(`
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
      <p class="hint">A job runs in an image: a small Linux system with tools. Jobs use the first one unless you choose another. An image is only downloaded if it isn't there, and takes more space once it is unpacked.</p>
      <div class="catalogue" data-catalogue></div>
      <div class="add-image" data-add-image></div>
    </section>
    <section class="card">
      <h2>Downloaded by Backyard</h2>
      <p class="hint">Every image that Backyard downloaded on this engine, also for jobs. Your own images are not listed, and Backyard never removes them.</p>
      <p class="hint">An image that a workflow file names is used instead of the one you chose in Backyard. The next job that needs a deleted image downloads it again. Images can share parts, so deleting one can free less than its size.</p>
      <p class="hint" data-images-total></p>
      <ul class="images" tabindex="-1" aria-label="Images downloaded by Backyard" data-images></ul>
      <div class="actions">
        <button class="secondary" type="button" data-prune-images>Prune unused</button>
        <span class="hint" role="status" data-images-note></span>
      </div>
      <div data-nightly-updates></div>
    </section>
    <section class="card">
      <h2>Cache</h2>
      <p class="hint">Each repository keeps its own caches between jobs, so tools, packages and checkouts usually don't have to be downloaded again.</p>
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
    </section>`);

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
