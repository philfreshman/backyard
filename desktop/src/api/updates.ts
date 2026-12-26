import { on } from "./events";
import { invoke } from "./invoke";

/** `byHand`: the app can't replace itself, so the user installs new versions. */
export type UpdatePlace = "replaceable" | "needsPermission" | "readOnly" | "byHand";

export type UpdatePhase =
    /** `noKey`: built without the key that updates are checked with. */
    | { state: "off"; reason: "noKey" | "notInstalled" }
    | { state: "notChecked" }
    | { state: "checking" }
    | { state: "upToDate" }
    /** Waits for the user. `place` says whether the app can be replaced where it is. */
    | { state: "available"; place: UpdatePlace }
    | { state: "downloading" }
    /** Downloaded, and waits until nothing is running. New runs still come. */
    | { state: "waiting"; oldWorker: boolean }
    /** Takes no new runs. `openRuns` is null until the worker has said it. */
    | { state: "finishing"; jobs: number; openRuns: number | null }
    | { state: "installing" };

export interface UpdateProblem {
    kind: "check" | "download" | "refused" | "install" | "notStarted";
    /** The error, or for `notStarted` the version. */
    detail: string;
}

/** The state of desktop/core/src/updates. */
export interface UpdateView {
    currentVersion: string;
    /** Whether updates install by themselves. */
    automatic: boolean;
    /** The app can't replace itself, so the user installs new versions. */
    byHand: boolean;
    /** This is the first start of this version. */
    updated: boolean;
    phase: UpdatePhase;
    /** `notes` is plain text from the release on GitHub. */
    offer: { version: string; notes: string } | null;
    problem: UpdateProblem | null;
}

/** Updates of the app itself. What a call changes comes through `onUpdate`. */
export interface UpdateApi {
    updateState(): Promise<UpdateView>;
    onUpdate(listener: (view: UpdateView) => void): Promise<void>;
    checkForUpdates(): Promise<void>;
    /** Installs once the jobs of this machine are done, and takes no new runs until then. */
    installUpdate(): Promise<void>;
    /** Takes new runs again and leaves the update for later. */
    keepTakingRuns(): Promise<void>;
    setAutomaticUpdates(automatic: boolean): Promise<void>;
    openReleasesPage(): Promise<void>;
}

export const updateApi: UpdateApi = {
    updateState: () => invoke("update_state"),
    onUpdate: (listener) => on("update-changed", listener),
    checkForUpdates: () => invoke("check_for_updates"),
    installUpdate: () => invoke("install_update"),
    keepTakingRuns: () => invoke("keep_taking_runs"),
    setAutomaticUpdates: (automatic) => invoke("set_automatic_updates", { automatic }),
    openReleasesPage: () => invoke("open_releases_page"),
};
