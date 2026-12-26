import { getCurrentWindow } from "@tauri-apps/api/window";
import type { EngineKind, EngineOption, ImageDownload } from "./engine";
import { on } from "./events";
import { invoke } from "./invoke";

/** Open: the app starts with the guide. Set aside: the dashboard offers to continue. */
export type GuideView = "open" | "setAside" | "closed";

export interface ChosenRepository {
    installationId: number;
    /** `owner/name` */
    name: string;
}

/** What became of a run; the states of desktop/core/src/runs.rs. */
export type RunState =
    | { name: "approved" }
    | { name: "preparing" }
    | { name: "running" }
    /** `conclusion` is GitHub's result, null while (or if) nobody has said it. */
    | { name: "finished"; conclusion: string | null }
    | { name: "refused"; reason: string }
    | { name: "handedBack"; detail: string | null };

export interface RunView {
    runId: number;
    repository: string;
    state: RunState;
    /** Whether at least one of its jobs really started on this machine. */
    ranHere: boolean;
}

export interface GuideSnapshot {
    /** Higher is newer. */
    revision: number;
    view: GuideView;
    /** The chosen repository, or the only linked one. */
    repository: ChosenRepository | null;
    firstJobRan: boolean;
    /** The run of `repository` to show, since the app started. */
    run: RunView | null;
    /** What the server can tell about runs; null until this machine has been online. */
    worker: { tellsRefusals: boolean; tellsResults: boolean } | null;
    image: ImageDownload;
}

/** What the setup guide needs from the app shell besides the parts that other pages use too. */
export interface GuideApi {
    guide(): Promise<GuideSnapshot>;
    showGuide(view: GuideView): Promise<GuideSnapshot>;
    chooseGuideRepository(repository: ChosenRepository): Promise<GuideSnapshot>;
    onGuide(listener: (guide: GuideSnapshot) => void): Promise<void>;
    /** Ends when the image is there or the download failed; `onGuide` tells how far it is. */
    fetchDefaultImage(): Promise<void>;
    engineOptions(): Promise<EngineOption[]>;
    /** Starts an installed engine. It can take a while longer until the engine answers. */
    startEngine(kind: EngineKind): Promise<void>;
    openInstallPage(kind: EngineKind): Promise<void>;
    /** The window was closed to the tray, or opened again. */
    onWindowShown(listener: (isShown: boolean) => void): Promise<void>;
}

export const guideApi: GuideApi = {
    guide: () => invoke("guide"),
    showGuide: (view) => invoke("show_guide", { view }),
    chooseGuideRepository: (repository) => invoke("choose_guide_repository", { repository }),
    onGuide: (listener) => on("guide-changed", listener),
    fetchDefaultImage: () => invoke("fetch_default_image"),
    engineOptions: () => invoke("engine_options"),
    startEngine: (kind) => invoke("start_engine", { kind }),
    openInstallPage: (kind) => invoke("open_install_page", { kind }),
    onWindowShown: async (listener) => {
        await on("window-shown", listener);
        // After an update, the app may start without showing its window.
        listener(await getCurrentWindow().isVisible());
    },
};
