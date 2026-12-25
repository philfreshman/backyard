import { listen } from "@tauri-apps/api/event";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { invoke } from "./invoke";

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
    | "circular_needs"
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

export type JobChoice =
    | "available"
    | "already_set_up"
    /** The fixed rules can't change it, for this reason. Claude might. */
    | { needs_claude: Refusal }
    | { refused: Refusal };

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
    /** Whether to offer that Claude looks at it. */
    claudeCanTry: boolean;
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

/** Everything that Claude would get to read, apart from the user's note. */
export interface ClaudePreview {
    /** Stands for the file on GitHub that is sent. */
    version: string;
    instructions: string;
    /** Includes the file and the ticked jobs. */
    message: string;
    isInstalled: boolean;
}

/** An answer that passed Backyard's rules. The sentences in it are Claude's. */
export interface ClaudeProposal {
    /** To take the new file by; null if every job stays as it is. */
    id: string | null;
    reviewed: {
        proposal: Proposal | null;
        changes: { job: string; what: string; why: string }[];
        leftAlone: { job: string; why: string }[];
        unsure: string[];
    };
    /** Of this computer. */
    processor: "arm" | "x64";
}

/** Why there is no answer; the codes of desktop/core/src/claude/output.rs. */
export type ClaudeFailure =
    | {
          code:
              | "not_installed"
              | "not_signed_in"
              | "too_old"
              | "timed_out"
              | "cancelled"
              | "broke_rules";
      }
    | { code: "limit_reached" | "failed"; detail: string };

/** A change that the user's own Claude Code proposes. */
export interface ClaudeApi {
    /** Reads the file again, and doesn't start Claude Code. */
    previewForClaude(
        choice: WorkflowChoice,
    ): Promise<{ preview: ClaudePreview } | { outdated: SetupAnswer }>;
    /** Sends nothing if the file is no longer the `version` from the preview. */
    askClaude(
        choice: WorkflowChoice,
        version: string,
        note: string,
    ): Promise<
        { proposed: ClaudeProposal } | { outdated: SetupAnswer } | { failed: ClaudeFailure }
    >;
    cancelClaude(): Promise<void>;
    /** Copies the proposal with this `id` and opens the file on GitHub. */
    editClaudeProposalOnGithub(choice: WorkflowChoice, id: string): Promise<Handover>;
}

/** Whether the app can open pull requests. The tokens for it never get here. */
export type PullRequestAccess =
    /** Backyard has no GitHub App for it yet. */
    | { state: "unavailable" }
    | { state: "signedOut" }
    /** `login` is null if GitHub didn't say it. */
    | { state: "signedIn"; login: string | null }
    /** The keychain is locked, or the user didn't allow it. */
    | { state: "unreadable"; error: string };

export type SignInEnd = "signed_in" | "denied" | "expired" | "cancelled";

/** Why there is no pull request; the codes of desktop/core/src/pull_request/open.rs. */
export type PullRequestRefusalReason =
    | "app_not_installed"
    | "repository_not_selected"
    | "no_write_access"
    | "organization_sign_in"
    | "file_gone"
    | "not_a_plain_file"
    | "archived"
    | "moved"
    | "rate_limited"
    | "branch_refused"
    | "pull_request_refused"
    | "no_free_branch"
    | "failed";

export interface PullRequestRefusal {
    reason: PullRequestRefusalReason;
    /** What GitHub said, in its own words. */
    detail: string | null;
    /** A branch that the app made and couldn't remove. */
    leftBranch: string | null;
}

export type PullRequestAnswer =
    /** `isNew` is false if it was open already. */
    | { opened: { number: number; isNew: boolean } }
    /** The file changed on GitHub since the proposal. Nothing was opened. */
    | { outdated: SetupAnswer }
    | "sign_in_needed"
    | { refused: PullRequestRefusal };

/** Pages about the access of the App for pull requests. */
export type AccessPage = "chooseRepositories" | "manageAccess";

export interface RepositoryCheck {
    /** Null when a file that was skipped could change the answer. */
    state: SetupState | null;
    workflows: WorkflowFileCheck[];
    /** A workflow to start with; null if the repository has one. */
    starter: Starter | null;
}

export type Language = "node" | "python" | "ruby" | "go" | "rust";

/** A workflow for a repository that has none. */
export interface Starter {
    /** Its name in `.github/workflows/`. */
    file: string;
    text: string;
    /** The default branch; null if the worker doesn't name it. */
    branch: string | null;
    /** Null if the worker is too old to tell. */
    languages: Language[] | null;
    /** Where the user has to fill in how the tests run. */
    withoutTests: Language[];
}

/** What the user finds on GitHub. Unless the whole file is filled in, it is in the clipboard. */
export type Creation = "filled_in" | "name_filled_in" | "workflow_page";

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

/** An engine this machine can have, and what it takes to get it running. */
export interface EngineOption {
    kind: EngineKind;
    label: string;
    setup:
        | { name: "notInstalled" }
        /** `startEngine` starts it. */
        | { name: "startable" }
        /** The user has to run this in a terminal. */
        | { name: "inTerminal"; command: string };
}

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

export type ImageDownload =
    | { name: "notStarted" }
    /** `isEstimate`: the engine hasn't said the whole size yet, so the total can still change. */
    | { name: "downloading"; received: number; total: number; isEstimate: boolean }
    | { name: "unpacking" }
    | { name: "ready" }
    | { name: "failed"; error: string };

/** `foreign`: it is there, but the app didn't download it, so it never removes it. */
export type ImagePresence = "unknown" | "missing" | "own" | "foreign";

/** An image that the app offers from the start. */
export interface CatalogueImage {
    /** What it is for. */
    title: string;
    reference: string;
    /** About how many bytes the download has, for the engine's kind of processor. */
    downloadSize: number;
    presence: ImagePresence;
}

export interface ImageCatalogue {
    images: CatalogueImage[];
    /** The engine that the images are on, if it says who it is. */
    engine: string | null;
    /** Why nobody knows which images are there. */
    problem: string | null;
}

export interface ImagePull {
    /** For cancelling this very download. */
    id: number;
    engine: string | null;
    reference: string;
    /** Only a download for the user can be cancelled. */
    pulledFor: "user" | "job" | "guide";
    progress: ImageDownload;
}

/** The downloads that are running, and why the last ones that the user started failed. */
export interface ImagePulls {
    running: ImagePull[];
    failures: { engine: string | null; reference: string; error: string }[];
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

/** A page of a repository on GitHub. */
export type RepositoryPage =
    | { name: "runs" }
    | { name: "run"; runId: number }
    | { name: "job"; runId: number; jobId: number }
    | { name: "newWorkflow" }
    | { name: "pullRequest"; number: number };

/** What the engine settings need from the app shell. */
export interface EngineApi {
    engineStatus(): Promise<EngineStatus>;
    setEngine(choice: EngineChoice): Promise<EngineStatus>;
    imageCache(): Promise<ImageCache>;
    /** Removes the images that the app downloaded and no container uses. */
    pruneImages(): Promise<{ spaceReclaimed: number }>;
    /** A download of an image ended, whoever started it. */
    onImagesChanged(listener: () => void): Promise<void>;
    imageCatalogue(): Promise<ImageCatalogue>;
    /** Answers at once, also while the engine is busy. */
    imagePulls(): Promise<ImagePulls>;
    /** Ends with the download. `imagePulls` tells whether it failed. */
    downloadImage(reference: string): Promise<void>;
    cancelImageDownload(id: number): Promise<void>;
    /** A download of an image began or got further. */
    onImageProgress(listener: () => void): Promise<void>;
    cacheSizes(): Promise<CacheSizes>;
    /** Removes the group's cache volumes of every repository, except those a job uses. */
    clearCache(group: CacheGroup): Promise<ClearedCaches>;
    /** A job ended, so caches may have grown. */
    onCachesChanged(listener: () => void): Promise<void>;
}

/** Opening pull requests, which takes a sign-in of its own. */
export interface PullRequestApi {
    pullRequestAccess(): Promise<PullRequestAccess>;
    /** Returns the code that the user types on GitHub. */
    startPullRequestSignIn(): Promise<string>;
    /** Ends when the user has typed the code, or gave up. */
    finishPullRequestSignIn(): Promise<SignInEnd>;
    cancelPullRequestSignIn(): Promise<void>;
    /** Copies the code and opens the page where GitHub asks for it. */
    enterCodeOnGithub(code: string): Promise<void>;
    openAccessPage(page: AccessPage): Promise<void>;
    /** Opens a pull request with the change, if the file is still the `version` shown. */
    openPullRequest(choice: WorkflowChoice, version: string): Promise<PullRequestAnswer>;
    /** Forgets the sign-in. Returns whether GitHub accepted the request to revoke its tokens. */
    signOutOfPullRequests(): Promise<boolean>;
}

/** What the dashboard needs from the app shell. */
export interface DesktopApi extends PullRequestApi, ClaudeApi {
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
    /** Opens GitHub's page for a new file with the suggested workflow. */
    createWorkflowOnGithub(repository: string, starter: Starter): Promise<Creation>;
    /** Sets a repository's default image; `null` goes back to the default. */
    setRepositoryImage(repository: string, image: string | null): Promise<Record<string, string>>;
    onStatus(listener: (status: ConnectionStatus) => void): Promise<void>;
    onLinks(listener: (links: LinkedInstallation[]) => void): Promise<void>;
    onLinkError(listener: (message: string) => void): Promise<void>;
}

/** What the setup guide needs from the app shell besides `DesktopApi` and `EngineApi`. */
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
    openOnGithub(repository: string, page: RepositoryPage): Promise<void>;
    /** The window was closed to the tray, or opened again. */
    onWindowShown(listener: (isShown: boolean) => void): Promise<void>;
}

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

export type ReportPartId = "versions" | "engine" | "settings" | "log";

export interface ReportPart {
    id: ReportPartId;
    title: string;
    text: string;
    /** The same text without the names of repositories. */
    textWithoutNames: string;
}

/** The report of desktop/core/src/problem_report.rs. */
export interface ProblemReport {
    id: number;
    parts: ReportPart[];
}

export interface ReportChoice {
    /** The report that was shown. */
    id: number;
    parts: ReportPartId[];
    hideRepositories: boolean;
}

export interface ProblemReportApi {
    prepareProblemReport(): Promise<ProblemReport>;
    /** Asks where to save it. Returns the name of the file, or null if the user cancelled. */
    saveProblemReport(choice: ReportChoice): Promise<string | null>;
}

/** How far a job got; the states of desktop/core/src/history/record.rs. */
export type JobState =
    | { name: "preparing" }
    | { name: "running" }
    /** `conclusion` is GitHub's result, null while (or if) nobody has said it. */
    | { name: "finished"; conclusion: string | null }
    | { name: "notStarted"; detail: string };

/** A job that came to this machine. Times are in ms; an older worker leaves out the names. */
export interface HistoryJob {
    runId: number;
    jobId: number;
    runAttempt: number | null;
    /** `owner/name` */
    repository: string;
    workflow: string | null;
    name: string | null;
    branch: string | null;
    commit: string | null;
    arrivedAt: number;
    startedAt: number | null;
    endedAt: number | null;
    state: JobState;
    /** Backyard was closed before the job ended. */
    interrupted: boolean;
    /** Why the server started the job's run again on GitHub (docs/pick.md), if it did. */
    movedBecause: string | null;
}

/** A run that went to GitHub, although its workflow asks for this machine. */
export interface GithubRun {
    runId: number;
    /** Null if an older worker told of it. */
    runAttempt: number | null;
    /** `owner/name` */
    repository: string;
    /** Null if someone else started the run, or it is from a fork. */
    workflowFile: string | null;
    /** A reason of docs/pick.md, or one that a newer worker knows. */
    reason: string;
    refusedAt: number;
}

export interface JobHistory {
    /** Newest first. */
    jobs: HistoryJob[];
    /** Newest first. */
    githubRuns: GithubRun[];
    keptDays: number;
    /** The saved history couldn't be read when the app started, so it began a new one. */
    wasUnreadable: boolean;
}

/** The jobs that this machine ran, and the runs that went to GitHub. The app records them, whether or not the window is open. */
export interface JobHistoryApi {
    jobHistory(): Promise<JobHistory>;
    /** A job arrived, a run went to GitHub, or something about one changed. */
    onJobHistoryChanged(listener: () => void): Promise<void>;
}

/** How a step of a job is going; the states of desktop/core/src/job_log/mod.rs. */
export type LogStepState =
    | "pending"
    | "running"
    | "succeeded"
    | "failed"
    | "cancelled"
    | "skipped"
    /** It ran, but nobody saw how it ended. */
    | "unknown";

/** Times are in ms. */
export interface LogStep {
    /** Null if only its lines were found. */
    name: string | null;
    state: LogStepState;
    startedAt: number | null;
    endedAt: number | null;
    hasLines: boolean;
}

export interface LogLine {
    /** Null for the further lines of a message. */
    at: number | null;
    /** Anything that a program can print. */
    text: string;
}

/** Lines of a step that follow each other. They are numbered from 0. */
export interface LogLines {
    first: number;
    /** The oldest line that can still be asked for. */
    oldest: number;
    lines: LogLine[];
}

export interface ShownLogLines extends LogLines {
    step: number;
    /** The lines after `lines`. They may still change, so they come again each time. */
    newest: LogLine[];
}

export interface JobLog {
    /** `unavailable`: the runner's files aren't there, or look different from what the app knows. */
    state: "waiting" | "following" | "ended" | "unavailable";
    /** The log ended before the job did, so its last lines are missing. */
    isIncomplete: boolean;
    steps: LogStep[];
    /** The step that is worth looking at now. */
    current: number | null;
    shown: ShownLogLines | null;
}

export interface WantedLogLines {
    /** Null for the current one. */
    step: number | null;
    /** The first line that is missing, or null to get the last ones. */
    from: number | null;
}

/** Lines from somewhere in a step. */
export interface LogPart extends LogLines {
    /** The number after the last line of the step. */
    end: number;
}

/** Where a line is. */
export interface LogPlace {
    /** The position of the step. */
    step: number;
    /** Its number, counted from 0. */
    line: number;
}

/** The lines of a step that have the text of a search. */
export interface StepHits {
    step: number;
    lines: number[];
}

/** What went wrong in a job that failed. */
export interface FailureSummary {
    /** The position of the step that failed, or null if the log doesn't say which one did. */
    step: number | null;
    /** The step and its last lines, as text that makes sense without the app. */
    text: string;
}

/** The logs of the running jobs and the saved ones of jobs that are over. */
export interface JobLogApi {
    /** The jobs that have a log. */
    jobLogs(): Promise<number[]>;
    jobLog(jobId: number, wanted: WantedLogLines): Promise<JobLog>;
    earlierLogLines(jobId: number, step: number, before: number): Promise<LogLines>;
    logLinesFrom(jobId: number, step: number, from: number): Promise<LogPart>;
    /** Searches all steps for plain text. Capital letters don't matter. */
    searchLog(jobId: number, text: string): Promise<StepHits[]>;
    /** Null if the log marks no error. */
    firstLogError(jobId: number): Promise<LogPlace | null>;
    /** Null if the job isn't known to have failed. */
    failureSummary(jobId: number): Promise<FailureSummary | null>;
    /** Copies the text of a summary as the user sees it. */
    copyFailureSummary(text: string): Promise<void>;
    /** Copies all lines of a step, also those that the window doesn't have. */
    copyLogStep(jobId: number, step: number): Promise<void>;
    /** Asks where to save all steps as a text file. Null if the user cancelled. */
    exportLog(jobId: number): Promise<string | null>;
}

/** A run on GitHub, or one attempt of it. */
export interface GithubAttempt {
    /** `owner/name` */
    repository: string;
    runId: number;
    /** Null for the latest one, if nobody knows which. */
    attempt: number | null;
}

/** A job of a run, as GitHub describes it. Times are in ms. */
export interface GithubJob {
    jobId: number;
    name: string | null;
    /** GitHub's word, such as `in_progress` or `completed`. */
    status: string | null;
    /** GitHub's word, such as `success`. Null while the job isn't over. */
    conclusion: string | null;
    startedAt: number | null;
    completedAt: number | null;
}

export interface GithubJobs {
    jobs: GithubJob[];
    /** How many there are, also those that are missing in `jobs` because there are too many. */
    total: number;
}

/** The logs of runs that went to GitHub. */
export interface GithubLogApi {
    githubRunJobs(run: GithubAttempt): Promise<GithubJobs>;
    /** Downloads a log from GitHub. From then on, `JobLogApi` has it, until the next one is opened. */
    openGithubLog(repository: string, jobId: number): Promise<void>;
}

export interface SavedLogs {
    /** For how many days logs stay. */
    days: number;
    choices: number[];
    /** What all of them together may take. */
    maxBytes: number;
    size: { logs: number; bytes: number };
}

/** The logs that the app keeps in files. */
export interface SavedLogsApi {
    savedLogs(): Promise<SavedLogs>;
    /** Also deletes the logs that are older than that. */
    setLogDays(days: number): Promise<void>;
    deleteSavedLogs(): Promise<void>;
}

/** Which results of a repository's jobs send a notification. */
export type NotifyWhen = "failures" | "always" | "never";

export interface NotificationSettings {
    /** By `owner/name`, lowercase. The others notify about failures. */
    repositories: Record<string, NotifyWhen>;
    /** `unknown`: the system doesn't tell. */
    permission: "allowed" | "notAsked" | "denied" | "unknown";
}

/** The notifications about results. The app shows them, whether or not the window is open. */
export interface NotificationApi {
    notificationSettings(): Promise<NotificationSettings>;
    setNotifications(repository: string, when: NotifyWhen): Promise<void>;
    /** Opens the page of the system's settings where the user can allow them. */
    openNotificationSettings(): Promise<void>;
    /** The ID of the job whose notification was clicked. Each click is handed out once. */
    takeJobToOpen(): Promise<number | null>;
    onJobToOpen(listener: () => void): Promise<void>;
}

async function on<T>(event: string, listener: (payload: T) => void): Promise<void> {
    await listen<T>(event, ({ payload }) => listener(payload));
}

/** The Tauri commands and events of src-tauri/src/main.rs. */
export const tauriApi: DesktopApi &
    EngineApi &
    GuideApi &
    UpdateApi &
    JobHistoryApi &
    JobLogApi &
    GithubLogApi &
    SavedLogsApi &
    NotificationApi &
    ProblemReportApi = {
    dashboard: () => invoke("dashboard"),
    startLink: () => invoke("start_link"),
    unlink: (installationId) => invoke("unlink", { installationId }),
    refreshLinks: () => invoke("refresh_links"),
    checkWorkflows: (installationId, repository) =>
        invoke("check_workflows", { installationId, repository }),
    proposeWorkflow: (choice) => invoke("propose_workflow", { choice }),
    editWorkflowOnGithub: (choice, version) =>
        invoke("edit_workflow_on_github", { choice, version }),
    previewForClaude: (choice) => invoke("preview_for_claude", { choice }),
    askClaude: (choice, version, note) => invoke("ask_claude", { choice, version, note }),
    cancelClaude: () => invoke("cancel_claude"),
    editClaudeProposalOnGithub: (choice, id) =>
        invoke("edit_claude_proposal_on_github", { choice, id }),
    createWorkflowOnGithub: (repository, starter) =>
        invoke("create_workflow_on_github", { repository, starter }),
    pullRequestAccess: () => invoke("pull_request_access"),
    startPullRequestSignIn: () => invoke("start_pull_request_sign_in"),
    finishPullRequestSignIn: () => invoke("finish_pull_request_sign_in"),
    cancelPullRequestSignIn: () => invoke("cancel_pull_request_sign_in"),
    enterCodeOnGithub: (code) => invoke("enter_code_on_github", { code }),
    openAccessPage: (page) => invoke("open_access_page", { page }),
    openPullRequest: (choice, version) => invoke("open_pull_request", { choice, version }),
    signOutOfPullRequests: () => invoke("sign_out_of_pull_requests"),
    engineStatus: () => invoke("engine_status"),
    setEngine: (choice) => invoke("set_engine", { choice }),
    imageCache: () => invoke("image_cache"),
    pruneImages: () => invoke("prune_images"),
    onImagesChanged: (listener) => on("images-changed", listener),
    imageCatalogue: () => invoke("image_catalogue"),
    imagePulls: () => invoke("image_pulls"),
    downloadImage: (reference) => invoke("download_image", { reference }),
    cancelImageDownload: (id) => invoke("cancel_image_download", { id }),
    onImageProgress: (listener) => on("image-progress", listener),
    cacheSizes: () => invoke("cache_sizes"),
    clearCache: (group) => invoke("clear_cache", { group }),
    onCachesChanged: (listener) => on("caches-changed", listener),
    setRepositoryImage: (repository, image) =>
        invoke("set_repository_image", { repository, image }),
    onStatus: (listener) => on("status-changed", listener),
    onLinks: (listener) => on("links-changed", listener),
    onLinkError: (listener) => on("link-error", listener),
    guide: () => invoke("guide"),
    showGuide: (view) => invoke("show_guide", { view }),
    chooseGuideRepository: (repository) => invoke("choose_guide_repository", { repository }),
    onGuide: (listener) => on("guide-changed", listener),
    fetchDefaultImage: () => invoke("fetch_default_image"),
    engineOptions: () => invoke("engine_options"),
    startEngine: (kind) => invoke("start_engine", { kind }),
    openInstallPage: (kind) => invoke("open_install_page", { kind }),
    openOnGithub: (repository, page) => invoke("open_on_github", { repository, page }),
    onWindowShown: async (listener) => {
        await on("window-shown", listener);
        // After an update, the app may start without showing its window.
        listener(await getCurrentWindow().isVisible());
    },
    updateState: () => invoke("update_state"),
    onUpdate: (listener) => on("update-changed", listener),
    checkForUpdates: () => invoke("check_for_updates"),
    installUpdate: () => invoke("install_update"),
    keepTakingRuns: () => invoke("keep_taking_runs"),
    setAutomaticUpdates: (automatic) => invoke("set_automatic_updates", { automatic }),
    openReleasesPage: () => invoke("open_releases_page"),
    prepareProblemReport: () => invoke("prepare_problem_report"),
    saveProblemReport: (choice) => invoke("save_problem_report", { choice }),
    jobLogs: () => invoke("job_logs"),
    jobLog: (jobId, wanted) => invoke("job_log", { jobId, wanted }),
    earlierLogLines: (jobId, step, before) => invoke("earlier_log_lines", { jobId, step, before }),
    logLinesFrom: (jobId, step, from) => invoke("log_lines_from", { jobId, step, from }),
    searchLog: (jobId, text) => invoke("search_log", { jobId, text }),
    firstLogError: (jobId) => invoke("first_log_error", { jobId }),
    failureSummary: (jobId) => invoke("failure_summary", { jobId }),
    copyFailureSummary: (text) => invoke("copy_failure_summary", { text }),
    copyLogStep: (jobId, step) => invoke("copy_log_step", { jobId, step }),
    exportLog: (jobId) => invoke("export_log", { jobId }),
    githubRunJobs: (run) => invoke("github_run_jobs", { run }),
    openGithubLog: (repository, jobId) => invoke("open_github_log", { repository, jobId }),
    savedLogs: () => invoke("saved_logs"),
    setLogDays: (days) => invoke("set_log_days", { days }),
    deleteSavedLogs: () => invoke("delete_saved_logs"),
    jobHistory: () => invoke("job_history"),
    onJobHistoryChanged: (listener) => on("job-history-changed", listener),
    notificationSettings: () => invoke("notification_settings"),
    setNotifications: (repository, when) => invoke("set_notifications", { repository, when }),
    openNotificationSettings: () => invoke("open_notification_settings"),
    takeJobToOpen: () => invoke("take_job_to_open"),
    onJobToOpen: (listener) => on("job-to-open", listener),
};
