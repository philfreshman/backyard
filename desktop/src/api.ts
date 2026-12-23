import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";

export type ConnectionStatus = "online" | "offline";

export interface LinkedInstallation {
  installationId: number;
  /** `owner/name`; empty until the worker has listed them. */
  repositories: string[];
}

export type SetupState = "not_set_up" | "needs_fix" | "ready";

/** The codes of desktop/core/src/workflow/verdict.rs. */
export type ProblemCode =
  | "invalid_yaml"
  | "not_a_workflow"
  | "no_runs_on"
  | "unknown_need"
  | "no_pick_job"
  | "no_id_token"
  | "no_runner_output"
  | "nobody_asks_pick"
  | "no_needs_pick"
  | "fixed_runs_on"
  | "missing_braces"
  | "unknown_output"
  | "extra_runner_labels"
  | "cannot_run_here";

export interface WorkflowProblem {
  code: ProblemCode;
  /** The job it is about; null if it is about the whole file. */
  job: string | null;
  line: number | null;
  detail: string | null;
}

export type BlockerCode =
  | "macos"
  | "windows"
  | "services"
  | "container"
  | "docker"
  | "reusable_workflow"
  | "special_runner"
  | "unknown_runner";

/** Why a job can't run on this machine. */
export interface JobBlocker {
  code: BlockerCode;
  /** The label, action or command in the file that causes it. */
  detail: string | null;
}

export interface JobCheck {
  id: string;
  placement: "pick" | "follows_pick" | "stays_on_github" | "cannot_run_here";
  blockers: JobBlocker[];
  /** Why some variants of its matrix can't run here, when others can. */
  partialBlockers: JobBlocker[];
}

export interface WorkflowCheck {
  state: SetupState;
  problems: WorkflowProblem[];
  jobs: JobCheck[];
}

export type SkipReason = "too_large" | "too_many_files";

export interface WorkflowFileCheck {
  name: string;
  outcome: { checked: WorkflowCheck } | { skipped: SkipReason };
}

export interface RepositoryCheck {
  /** Null when a file that was skipped could change the answer. */
  state: SetupState | null;
  workflows: WorkflowFileCheck[];
}

export interface DashboardState {
  status: ConnectionStatus;
  deviceId: string;
  links: LinkedInstallation[];
  /** Default job image per repository (`owner/name`); others use `defaultImage`. */
  repositoryImages: Record<string, string>;
  defaultImage: string;
  suggestedImages: string[];
}

export interface CachedImage {
  id: string;
  /** `name:tag`; empty for untagged images. */
  tags: string[];
  size: number;
}

export interface ImageCache {
  images: CachedImage[];
  /** Sum of image sizes; shared layers count once per image, so disk use is at most this. */
  totalSize: number;
}

/** Disk use of one kind of cache, over every repository. */
export interface CacheGroupSize {
  volumes: number;
  /** Bytes; null when the engine doesn't report volume sizes. */
  size: number | null;
}

export type CacheGroup = "tools" | "gitAndPackages";

export type CacheSizes = Record<CacheGroup, CacheGroupSize>;

export interface ClearedCaches {
  removed: number;
  /** Caches a running job uses; they stay. */
  inUse: number;
}

export type EngineKind = "orbstack" | "docker-desktop" | "colima" | "podman" | "docker";

export type EngineChoice =
  | { mode: "auto" }
  | { mode: "engine"; kind: EngineKind }
  | { mode: "socket"; path: string };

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
  imageCache(): Promise<ImageCache>;
  /** Removes every image no container uses. */
  pruneImages(): Promise<{ spaceReclaimed: number }>;
  /** An approved run pulled an image. */
  onImagesChanged(listener: () => void): Promise<void>;
  cacheSizes(): Promise<CacheSizes>;
  /** Removes the group's cache volumes of every repository, except those a job uses. */
  clearCache(group: CacheGroup): Promise<ClearedCaches>;
  /** A job ended, so caches may have grown. */
  onCachesChanged(listener: () => void): Promise<void>;
}

/** What the dashboard needs from the app shell. */
export interface DesktopApi {
  dashboard(): Promise<DashboardState>;
  /** Opens GitHub's install page; the link completes through the deep link. */
  startLink(): Promise<void>;
  unlink(installationId: number): Promise<LinkedInstallation[]>;
  refreshLinks(): Promise<LinkedInstallation[]>;
  /** Whether the workflows of a linked repository can use Backyard. */
  checkWorkflows(installationId: number, repository: string): Promise<RepositoryCheck>;
  /** Sets a repository's default image; `null` goes back to the default. */
  setRepositoryImage(repository: string, image: string | null): Promise<Record<string, string>>;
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
  checkWorkflows: (installationId, repository) =>
    invoke("check_workflows", { installationId, repository }),
  engineStatus: () => invoke("engine_status"),
  setEngine: (choice) => invoke("set_engine", { choice }),
  imageCache: () => invoke("image_cache"),
  pruneImages: () => invoke("prune_images"),
  onImagesChanged: (listener) => on("images-changed", listener),
  cacheSizes: () => invoke("cache_sizes"),
  clearCache: (group) => invoke("clear_cache", { group }),
  onCachesChanged: (listener) => on("caches-changed", listener),
  setRepositoryImage: (repository, image) => invoke("set_repository_image", { repository, image }),
  onStatus: (listener) => on("status-changed", listener),
  onLinks: (listener) => on("links-changed", listener),
  onLinkError: (listener) => on("link-error", listener),
};
