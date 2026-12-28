import { on } from "./events";
import { invoke } from "./invoke";

export type ConnectionStatus = "online" | "offline";

export interface LinkedInstallation {
    installationId: number;
    /** `owner/name`; empty until the worker has listed them. */
    repositories: string[];
}

export interface DashboardState {
    status: ConnectionStatus;
    deviceId: string;
    links: LinkedInstallation[];
    /** Default job image per repository (`owner/name`); others use `defaultImage`. */
    repositoryImages: Record<string, string>;
    defaultImage: string;
    suggestedImages: string[];
    /** The repositories that get no suggestion for their image any more, in lower case. */
    dismissedImages: string[];
}

/** This device: its connection to the worker, its links and what the dashboard starts with. */
export interface DeviceApi {
    dashboard(): Promise<DashboardState>;
    /** Opens GitHub's install page; the link completes through the deep link. */
    startLink(): Promise<void>;
    unlink(installationId: number): Promise<LinkedInstallation[]>;
    refreshLinks(): Promise<LinkedInstallation[]>;
    /** Sets a repository's default image; `null` goes back to the default. */
    setRepositoryImage(repository: string, image: string | null): Promise<Record<string, string>>;
    /** Never suggests an image for the repository again. Returns all such repositories. */
    dismissImageSuggestion(repository: string): Promise<string[]>;
    onStatus(listener: (status: ConnectionStatus) => void): Promise<void>;
    onLinks(listener: (links: LinkedInstallation[]) => void): Promise<void>;
    onLinkError(listener: (message: string) => void): Promise<void>;
}

export const deviceApi: DeviceApi = {
    dashboard: () => invoke("dashboard"),
    startLink: () => invoke("start_link"),
    unlink: (installationId) => invoke("unlink", { installationId }),
    refreshLinks: () => invoke("refresh_links"),
    setRepositoryImage: (repository, image) =>
        invoke("set_repository_image", { repository, image }),
    dismissImageSuggestion: (repository) => invoke("dismiss_image_suggestion", { repository }),
    onStatus: (listener) => on("status-changed", listener),
    onLinks: (listener) => on("links-changed", listener),
    onLinkError: (listener) => on("link-error", listener),
};
