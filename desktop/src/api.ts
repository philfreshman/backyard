import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";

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
}

/** What the dashboard needs from the app shell. */
export interface DesktopApi {
  dashboard(): Promise<DashboardState>;
  /** Opens GitHub's install page; the link completes through the deep link. */
  startLink(): Promise<void>;
  unlink(installationId: number): Promise<LinkedInstallation[]>;
  refreshLinks(): Promise<LinkedInstallation[]>;
  onStatus(listener: (status: ConnectionStatus) => void): Promise<void>;
  onLinks(listener: (links: LinkedInstallation[]) => void): Promise<void>;
  onLinkError(listener: (message: string) => void): Promise<void>;
}

async function on<T>(event: string, listener: (payload: T) => void): Promise<void> {
  await listen<T>(event, ({ payload }) => listener(payload));
}

/** The Tauri commands and events of src-tauri/src/main.rs. */
export const tauriApi: DesktopApi = {
  dashboard: () => invoke("dashboard"),
  startLink: () => invoke("start_link"),
  unlink: (installationId) => invoke("unlink", { installationId }),
  refreshLinks: () => invoke("refresh_links"),
  onStatus: (listener) => on("status-changed", listener),
  onLinks: (listener) => on("links-changed", listener),
  onLinkError: (listener) => on("link-error", listener),
};
