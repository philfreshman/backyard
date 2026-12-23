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
  /** What the app can change in the file; null if it was skipped. */
  setup: SetupOptions | null;
}

/** Why the app proposes no change; the codes of desktop/core/src/workflow/setup/refusal.rs. */
export type RefusalCode =
  | "not_a_workflow"
  | "unusual_layout"
  | "unreadable_characters"
  | "shared_text"
  | "called_by_others"
  | "name_taken"
  | "pick_needs_fix"
  | "several_picks"
  | "pick_can_be_skipped"
  | "nothing_ticked"
  | "unknown_job"
  | "cannot_run_here"
  | "computed_runner"
  | "runs_after_failures"
  | "looks_at_all_needs"
  | "nothing_to_change"
  | "still_has_problems"
  | "changes_too_much";

export interface Refusal {
  code: RefusalCode;
  /** The job it is about; null if it is about the whole file. */
  job: string | null;
  line: number | null;
  problems: WorkflowProblem[];
}

export type JobChoice = "available" | "already_set_up" | { refused: Refusal };

/** The jobs of a file that the user can tick. */
export interface SetupOptions {
  /** Why nothing in the file can be changed. */
  refusal: Refusal | null;
  jobs: { id: string; choice: JobChoice }[];
}

export type LineChange = "same" | "changed" | "added" | "removed";

interface FileLine {
  number: number;
  text: string;
}

/** What stands next to each other when two versions of a file are shown side by side. */
export interface ComparedRow {
  change: LineChange;
  before: FileLine | null;
  after: FileLine | null;
}

/** What a change means besides where the jobs run. */
export interface SetupNote {
  code: "loses_version" | "misses_pick";
  job: string;
  detail: string;
}

export interface Proposal {
  text: string;
  rows: ComparedRow[];
  notes: SetupNote[];
}

export interface SetupAnswer {
  /** Stands for the file on GitHub that the outcome is based on. */
  version: string;
  outcome: { proposal: Proposal } | { refused: Refusal };
}

/** The jobs the user ticked in a workflow file. */
export interface WorkflowChoice {
  installationId: number;
  repository: string;
  file: string;
  jobs: string[];
}

export type Handover =
  /** Copied, and the browser opened GitHub: its editor, or else a page that only shows the file. */
  | { opened: { isEditor: boolean } }
  | { only_copied: { url: string; error: string } }
  /** The file changed on GitHub since the proposal. Nothing was copied. */
  | { outdated: SetupAnswer };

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
  /** The change that lets the ticked jobs run on this machine, or why there is none. */
  proposeWorkflow(choice: WorkflowChoice): Promise<SetupAnswer>;
  /** Copies the changed file and opens GitHub, if the file is still the `version` shown. */
  editWorkflowOnGithub(choice: WorkflowChoice, version: string): Promise<Handover>;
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
  proposeWorkflow: (choice) => invoke("propose_workflow", { choice }),
  editWorkflowOnGithub: (choice, version) => invoke("edit_workflow_on_github", { choice, version }),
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
