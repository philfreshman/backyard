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

export type EngineKind = "orbstack" | "docker-desktop" | "colima" | "podman" | "docker";

export type EngineChoice =
  { mode: "auto" } | { mode: "engine"; kind: EngineKind } | { mode: "socket"; path: string };

export type EngineHealth =
  | { state: "healthy"; product: string; version: string; apiVersion: string }
  | { state: "unreachable"; error: string };

export interface EngineStatus {
  choice: EngineChoice;
  /** Every engine this platform can have; `socket` is null when it wasn't found. */
  engines: { kind: EngineKind; label: string; socket: string | null }[];
  /** The socket jobs use, if the choice resolves to one. */
  socket: string | null;
  health: EngineHealth;
}

/** What the engine settings need from the app shell. */
export interface EngineApi {
  engineStatus(): Promise<EngineStatus>;
  setEngine(choice: EngineChoice): Promise<EngineStatus>;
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
export const tauriApi: DesktopApi & EngineApi = {
  dashboard: () => invoke("dashboard"),
  startLink: () => invoke("start_link"),
  unlink: (installationId) => invoke("unlink", { installationId }),
  refreshLinks: () => invoke("refresh_links"),
  engineStatus: () => invoke("engine_status"),
  setEngine: (choice) => invoke("set_engine", { choice }),
  onStatus: (listener) => on("status-changed", listener),
  onLinks: (listener) => on("links-changed", listener),
  onLinkError: (listener) => on("link-error", listener),
};
