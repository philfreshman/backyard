// Hide the console window on Windows release builds.
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

#[cfg(target_os = "linux")]
mod browser;
mod job_history;
mod job_log;
mod keychain;
mod notifications;
mod problem_report;
mod save_window;
mod tray;
mod updater;

use backyard_core::activity::{Activity, InProgress, Work};
use backyard_core::app_log;
use backyard_core::cache::{self, CacheGroup, CacheSizes, Cleared, DockerCaches, WorkspaceLeases};
use backyard_core::claude::{AcceptedProposals, AskOutcome, Claude, PreviewOutcome};
use backyard_core::connection::{
    self, ConnectionSettings, ConnectionStatus, DeviceMessage, JobAssignment, Outgoing,
    RunApproval, WorkerEvent,
};
use backyard_core::device_key::{self, DeviceKey};
use backyard_core::engine::{self, EngineChoice, EngineId, EngineKind, EngineStatus, Platform};
use backyard_core::engine_start::{self, EngineOption};
use backyard_core::executor::{self, Engine};
use backyard_core::github_log::Downloads;
use backyard_core::github_page::{AccessPage, RepositoryPage};
use backyard_core::guide::{ChosenRepository, Guide, GuideSnapshot, GuideView};
use backyard_core::history::JobHistory;
use backyard_core::image_catalogue::{self, CatalogueView, Processor};
use backyard_core::image_pulls::{AppImages, Change, ImagePulls, PulledFor, PullsView};
use backyard_core::images::{self, DockerImages, ImageCache, Pruned, PulledImagesFile};
use backyard_core::install::InstallFlow;
use backyard_core::job_log::JobLogs;
use backyard_core::linking::Linker;
use backyard_core::links::{LinkedInstallation, LinksFile};
use backyard_core::log_archive::LogArchive;
use backyard_core::log_events;
use backyard_core::problem_report::ProblemReports;
use backyard_core::pull_request::{
    Endpoints, PullRequestAccess, PullRequestAnswer, PullRequests, SignInEnd,
};
use backyard_core::report_detail::ReportDetail;
use backyard_core::runner_version::{RunnerVersions, LATEST_RELEASE_URL};
use backyard_core::settings::{Settings, SettingsFile};
use backyard_core::system;
use backyard_core::updates::{self, OffReason, RecordFile, Request, UpdateView, Updates};
use backyard_core::worker_client::{WorkerClient, DEFAULT_WORKER_URL};
use backyard_core::workflow::{RepositoryCheck, Starter};
use backyard_core::workflow_create::Creation;
use backyard_core::workflow_edit::{Handover, PreparedEdit, SetupAnswer, WorkflowChoice};
use serde::Serialize;
use std::collections::BTreeMap;
use std::path::Path;
use std::sync::{Arc, Mutex};
use std::time::{SystemTime, UNIX_EPOCH};
use tauri::ipc::Invoke;
use tauri::{AppHandle, Emitter, Manager, RunEvent, State, Window, WindowEvent, Wry};
use tauri_plugin_clipboard_manager::ClipboardExt;
use tauri_plugin_deep_link::DeepLinkExt;
use tauri_plugin_opener::OpenerExt;
use tokio::sync::{mpsc, watch, Notify};
use url::Url;

/// The GitHub App's URL name (github.com/apps/<slug>). GitHub derives it from the App's name,
/// Backyard CI: the plain name Backyard is reserved for the `backyard` account.
const DEFAULT_APP_SLUG: &str = "backyard-ci";

/// The client ID of the second GitHub App, which opens pull requests. It is no secret. Empty until
/// that App is registered (docs/github-app.md); until then the window doesn't offer pull requests.
const PULL_REQUEST_CLIENT_ID: &str = "";
/// The URL name of that App.
const PULL_REQUEST_APP_SLUG: &str = "backyard-ci-pull-requests";

/// Where every version can be downloaded by hand.
const RELEASES_PAGE: &str = "https://github.com/philfreshman/backyard/releases";

struct AppState {
    linker: Linker,
    pull_requests: PullRequests,
    pull_request_app_slug: String,
    claude: Claude,
    accepted_proposals: AcceptedProposals,
    device_id: String,
    status: watch::Receiver<ConnectionStatus>,
    settings: Mutex<SettingsFile>,
    /// Every download of an image, and which images are the app's own: the only ones it prunes.
    image_pulls: ImagePulls,
    guide: Guide,
    history: JobHistory,
    /// The logs of the running jobs. The window reads them from `logs`.
    job_logs: Arc<JobLogs>,
    logs: LogArchive,
    log_downloads: Downloads,
    runner_versions: RunnerVersions,
    /// Which repositories' work folder volumes a running job uses.
    workspaces: WorkspaceLeases,
    /// Reports for the worker, sent once the device is online.
    to_worker: mpsc::UnboundedSender<Outgoing>,
    /// What a restart for an update has to wait for.
    activity: Activity,
    /// Ends the wait before the next connection attempt.
    connect_now: Arc<Notify>,
    updates: Updates,
    /// `None` while updates are off.
    updater: Option<Arc<updater::PluginUpdater<Wry>>>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Dashboard {
    status: ConnectionStatus,
    device_id: String,
    links: Vec<LinkedInstallation>,
    /// Default image per repository; repositories without one use `default_image`.
    repository_images: BTreeMap<String, String>,
    default_image: &'static str,
    suggested_images: Vec<&'static str>,
}

#[tauri::command]
fn dashboard(state: State<'_, AppState>) -> Result<Dashboard, String> {
    Ok(Dashboard {
        status: *state.status.borrow(),
        device_id: state.device_id.clone(),
        links: state.linker.links().map_err(|e| e.to_string())?,
        repository_images: load_settings(&state)?.repository_images,
        default_image: images::DEFAULT_IMAGE,
        suggested_images: images::suggested_images(),
    })
}

/// Opens GitHub's install page; the deep link it ends with completes the link.
#[tauri::command]
fn start_link(app: AppHandle, state: State<'_, AppState>) -> Result<(), String> {
    open_in_browser(&app, &state.linker.start(now_ms()))
}

#[tauri::command]
async fn unlink(
    app: AppHandle,
    state: State<'_, AppState>,
    installation_id: u64,
) -> Result<Vec<LinkedInstallation>, String> {
    let _work = state.activity.begin(Work::Request);
    let links = state
        .linker
        .unlink(installation_id, now_ms())
        .await
        .map_err(|e| e.to_string())?;
    announce_guide(&app);
    Ok(links)
}

#[tauri::command]
async fn refresh_links(
    app: AppHandle,
    state: State<'_, AppState>,
) -> Result<Vec<LinkedInstallation>, String> {
    let links = state
        .linker
        .refresh(now_ms())
        .await
        .map_err(|e| e.to_string())?;
    announce_guide(&app);
    Ok(links)
}

/// What the setup guide shows, apart from the engine and the workflow files.
#[tauri::command]
fn guide(state: State<'_, AppState>) -> Result<GuideSnapshot, String> {
    guide_snapshot(&state)
}

/// Opens the guide, sets it aside for later, or closes it.
#[tauri::command]
fn show_guide(state: State<'_, AppState>, view: GuideView) -> Result<GuideSnapshot, String> {
    state.guide.show(view).map_err(|e| e.to_string())?;
    guide_snapshot(&state)
}

/// Chooses the repository whose first run the guide waits for.
#[tauri::command]
fn choose_guide_repository(
    state: State<'_, AppState>,
    repository: ChosenRepository,
) -> Result<GuideSnapshot, String> {
    state.guide.choose(repository).map_err(|e| e.to_string())?;
    guide_snapshot(&state)
}

/// Downloads the default image unless it is there. The guide shows how far it is.
#[tauri::command]
async fn fetch_default_image(app: AppHandle, state: State<'_, AppState>) -> Result<(), String> {
    let _work = state.activity.begin(Work::ImageDownload);
    let engine = engine_in_use(&state).await?;
    let images = engine.images(&state, PulledFor::Guide);
    let guide = &state.guide.image;
    guide.fetch(&images, &|| announce_guide(&app)).await;
    Ok(())
}

/// The engines this machine can have, and which of them are installed.
#[tauri::command]
fn engine_options() -> Vec<EngineOption> {
    engine_start::options(&Platform::current(), |path| Path::new(path).exists())
}

/// Starts an installed engine. Only ever called when the user asks for it.
#[tauri::command]
async fn start_engine(state: State<'_, AppState>, kind: EngineKind) -> Result<(), String> {
    let _work = state.activity.begin(Work::EngineStart);
    engine_start::start_command(&Platform::current(), kind, |path| Path::new(path).exists())
        .ok_or_else(|| format!("{} can't be started from here", kind.label()))?
        .run()
        .await
}

#[tauri::command]
fn open_install_page(app: AppHandle, kind: EngineKind) -> Result<(), String> {
    open_in_browser(&app, engine_start::install_page(kind))
}

#[tauri::command]
fn open_on_github(app: AppHandle, repository: String, page: RepositoryPage) -> Result<(), String> {
    open_in_browser(&app, page.url(&repository).as_str())
}

fn open_in_browser(app: &AppHandle, url: &str) -> Result<(), String> {
    #[cfg(target_os = "linux")]
    if browser::open_from_app_image(url) {
        return Ok(());
    }
    app.opener()
        .open_url(url, None::<&str>)
        .map_err(|e| e.to_string())
}

fn guide_snapshot(state: &AppState) -> Result<GuideSnapshot, String> {
    let links = state.linker.links().map_err(|e| e.to_string())?;
    Ok(state.guide.snapshot(&links))
}

/// Tells the window that something in the guide changed.
fn announce_guide(app: &AppHandle) {
    match guide_snapshot(&app.state::<AppState>()) {
        Ok(snapshot) => {
            let _ = app.emit("guide-changed", snapshot);
        }
        Err(error) => app_log::error(format_args!("could not update the setup guide: {error}")),
    }
}

/// Reads a repository's workflow files through the worker and says whether they can use Backyard.
#[tauri::command]
async fn check_workflows(
    state: State<'_, AppState>,
    installation_id: u64,
    repository: String,
) -> Result<RepositoryCheck, String> {
    state
        .linker
        .check_workflows(installation_id, &repository, now_ms())
        .await
        .map_err(|e| e.to_string())
}

/// The change that lets the ticked jobs of a workflow run here, or why there is none.
#[tauri::command]
async fn propose_workflow(
    state: State<'_, AppState>,
    choice: WorkflowChoice,
) -> Result<SetupAnswer, String> {
    state
        .linker
        .propose_workflow(&choice, now_ms())
        .await
        .map_err(|e| e.to_string())
}

/// Copies the changed workflow and opens the file on GitHub, where the user pastes it. `version`
/// is the one of the proposal the user saw.
#[tauri::command]
async fn edit_workflow_on_github(
    app: AppHandle,
    state: State<'_, AppState>,
    choice: WorkflowChoice,
    version: String,
) -> Result<Handover, String> {
    let edit = state
        .linker
        .prepare_edit(&choice, &version, now_ms())
        .await
        .map_err(|e| e.to_string())?;
    hand_over(&app, edit)
}

/// What Claude would get to read, for the user to look at first.
#[tauri::command]
async fn preview_for_claude(
    state: State<'_, AppState>,
    choice: WorkflowChoice,
) -> Result<PreviewOutcome, String> {
    state
        .linker
        .preview_for_claude(&state.claude, &choice, now_ms())
        .await
        .map_err(|e| e.to_string())
}

/// Asks the user's Claude Code. `version` is the one of the file the user saw in the preview.
#[tauri::command]
async fn ask_claude(
    state: State<'_, AppState>,
    choice: WorkflowChoice,
    version: String,
    note: String,
) -> Result<AskOutcome, String> {
    let _work = state.activity.begin(Work::Request);
    let (claude, accepted) = (&state.claude, &state.accepted_proposals);
    state
        .linker
        .ask_claude(claude, accepted, &choice, &version, &note, now_ms())
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
fn cancel_claude(state: State<'_, AppState>) {
    state.claude.cancel();
}

/// Like `edit_workflow_on_github`, for the proposal of Claude's with this `id`.
#[tauri::command]
async fn edit_claude_proposal_on_github(
    app: AppHandle,
    state: State<'_, AppState>,
    choice: WorkflowChoice,
    id: String,
) -> Result<Handover, String> {
    let edit = state
        .linker
        .prepare_claude_edit(&state.accepted_proposals, &choice, &id, now_ms())
        .await
        .map_err(|e| e.to_string())?;
    hand_over(&app, edit)
}

fn hand_over(app: &AppHandle, edit: PreparedEdit) -> Result<Handover, String> {
    edit.hand_over(|text| copy_file(app, text), |url| open_in_browser(app, url))
}

/// Opens GitHub's page for a new file with the workflow that was suggested for `repository`.
#[tauri::command]
fn create_workflow_on_github(
    app: AppHandle,
    repository: String,
    starter: Starter,
) -> Result<Creation, String> {
    starter.hand_over(
        &repository,
        |text| copy_file(&app, text),
        |url| open_in_browser(&app, url),
    )
}

fn copy_file(app: &AppHandle, text: String) -> Result<(), String> {
    copy_text(app, text).map_err(|e| format!("the new file couldn't be copied: {e}"))
}

fn copy_text(app: &AppHandle, text: String) -> Result<(), String> {
    app.clipboard().write_text(text).map_err(|e| e.to_string())
}

/// Whether the app can open pull requests, and as whom.
#[tauri::command]
async fn pull_request_access(state: State<'_, AppState>) -> Result<PullRequestAccess, String> {
    Ok(state.pull_requests.access().await)
}

/// Returns the code that the user types on GitHub. The tokens that follow never reach the window.
#[tauri::command]
async fn start_pull_request_sign_in(state: State<'_, AppState>) -> Result<String, String> {
    let sign_in = state.pull_requests.sign_in().map_err(|e| e.to_string())?;
    sign_in.start().await.map_err(|e| e.to_string())
}

/// Ends when the user has typed the code on GitHub, or gave up.
#[tauri::command]
async fn finish_pull_request_sign_in(state: State<'_, AppState>) -> Result<SignInEnd, String> {
    let _work = state.activity.begin(Work::Request);
    let sign_in = state.pull_requests.sign_in().map_err(|e| e.to_string())?;
    sign_in.finish(now_ms).await.map_err(|e| e.to_string())
}

#[tauri::command]
fn cancel_pull_request_sign_in(state: State<'_, AppState>) {
    if let Ok(sign_in) = state.pull_requests.sign_in() {
        sign_in.cancel();
    }
}

/// Copies the code of the sign-in and opens the page where GitHub asks for it.
#[tauri::command]
fn enter_code_on_github(
    app: AppHandle,
    state: State<'_, AppState>,
    code: String,
) -> Result<(), String> {
    // The window shows the code as well, so the user can type it if this fails.
    let _ = app.clipboard().write_text(code);
    let page = AccessPage::EnterCode.url(&state.pull_request_app_slug);
    open_in_browser(&app, page.as_str())
}

#[tauri::command]
fn open_access_page(
    app: AppHandle,
    state: State<'_, AppState>,
    page: AccessPage,
) -> Result<(), String> {
    open_in_browser(&app, page.url(&state.pull_request_app_slug).as_str())
}

/// Opens a pull request with the change the user saw for `version`.
#[tauri::command]
async fn open_pull_request(
    state: State<'_, AppState>,
    choice: WorkflowChoice,
    version: String,
) -> Result<PullRequestAnswer, String> {
    let _work = state.activity.begin(Work::Request);
    state
        .linker
        .require_linked(&choice)
        .map_err(|e| e.to_string())?;
    state
        .pull_requests
        .open(&choice, &version, now_ms())
        .await
        .map_err(|e| e.to_string())
}

/// Forgets the tokens. Returns whether GitHub revoked them too.
#[tauri::command]
async fn sign_out_of_pull_requests(state: State<'_, AppState>) -> Result<bool, String> {
    let sign_in = state.pull_requests.sign_in().map_err(|e| e.to_string())?;
    sign_in.sign_out().await.map_err(|e| e.to_string())
}

/// The engines found on this machine, the chosen one, and whether it answers.
#[tauri::command]
async fn engine_status(state: State<'_, AppState>) -> Result<EngineStatus, String> {
    current_engine(&state).await
}

async fn current_engine(state: &AppState) -> Result<EngineStatus, String> {
    let choice = load_settings(state)?.engine;
    Ok(logged_status(choice).await)
}

async fn logged_status(choice: EngineChoice) -> EngineStatus {
    let status = engine::status(choice, detect_engines()).await;
    log_events::engine_status(&status);
    status
}

/// Notes at the start which engine there is.
fn log_engine(app: AppHandle) {
    tauri::async_runtime::spawn(async move {
        if let Err(error) = current_engine(&app.state::<AppState>()).await {
            app_log::error(format_args!("could not check the engine: {error}"));
        }
    });
}

#[tauri::command]
async fn set_engine(
    app: AppHandle,
    state: State<'_, AppState>,
    choice: EngineChoice,
) -> Result<EngineStatus, String> {
    {
        let file = state.settings.lock().unwrap();
        let mut settings = file.load().map_err(|e| e.to_string())?;
        settings.engine = choice.clone();
        file.save(&settings).map_err(|e| e.to_string())?;
    }
    // Settings lists the images of the engine in use.
    let _ = app.emit("images-changed", ());
    Ok(logged_status(choice).await)
}

/// Sets or clears (`None`) the default image of a linked repository.
#[tauri::command]
fn set_repository_image(
    state: State<'_, AppState>,
    repository: String,
    image: Option<String>,
) -> Result<BTreeMap<String, String>, String> {
    let file = state.settings.lock().unwrap();
    let mut settings = file.load().map_err(|e| e.to_string())?;
    settings
        .set_repository_image(&repository, image.as_deref())
        .map_err(|e| e.to_string())?;
    file.save(&settings).map_err(|e| e.to_string())?;
    Ok(settings.repository_images)
}

#[tauri::command]
async fn image_cache(state: State<'_, AppState>) -> Result<ImageCache, String> {
    let engine = engine_in_use(&state).await?;
    engine.id.clone()?;
    let images = engine.images(&state, PulledFor::User);
    let own = images.own_images().await.map_err(|e| e.to_string())?;
    images.store.cache(&own).await.map_err(|e| e.to_string())
}

/// The images that the app offers, and which of them are there.
#[tauri::command]
async fn image_catalogue(state: State<'_, AppState>) -> Result<CatalogueView, String> {
    let engine = match engine_in_use(&state).await {
        Ok(engine) => engine,
        Err(problem) => return Ok(image_catalogue::view_without_engine(problem)),
    };
    let processor = engine.processor;
    let images = engine.images(&state, PulledFor::User);
    let view = image_catalogue::view(&images, processor).await;
    Ok(view.unwrap_or_else(|error| image_catalogue::view_without_engine(error.to_string())))
}

/// The downloads of images that are running. Doesn't ask the engine, which can be slow while it
/// unpacks one.
#[tauri::command]
fn image_pulls(state: State<'_, AppState>) -> PullsView {
    state.image_pulls.view()
}

/// Downloads an image of the catalogue. Ends with the download, also with one that failed or was
/// cancelled.
#[tauri::command]
async fn download_image(state: State<'_, AppState>, reference: String) -> Result<(), String> {
    let image = image_catalogue::find(&reference)
        .ok_or_else(|| format!("{reference} is not in the list of images"))?;
    let _work = state.activity.begin(Work::ImageDownload);
    let engine = engine_in_use(&state).await?;
    let images = engine.images(&state, PulledFor::User);
    images.download(image.reference).await;
    Ok(())
}

#[tauri::command]
fn cancel_image_download(state: State<'_, AppState>, id: u64) {
    state.image_pulls.cancel(id);
}

/// Removes the images the app pulled that no container uses.
#[tauri::command]
async fn prune_images(state: State<'_, AppState>) -> Result<Pruned, String> {
    let _work = state.activity.begin(Work::Request);
    let engine = engine_in_use(&state).await?;
    let images = engine.images(&state, PulledFor::User);
    images.prune().await.map_err(|e| e.to_string())
}

/// Disk use of the repositories' cache volumes.
#[tauri::command]
async fn cache_sizes(state: State<'_, AppState>) -> Result<CacheSizes, String> {
    let socket = engine_socket(&state).await?;
    let caches = DockerCaches::new(engine::connect(&socket).map_err(|e| e.to_string())?);
    let caches = match engine::connect_newest(&socket).await {
        Ok(newest) => caches.with_sizes_from(newest),
        // Sizes stay unknown.
        Err(_) => caches,
    };
    cache::sizes(&caches).await.map_err(|e| e.to_string())
}

/// Removes a group's cache volumes, except those a running job uses.
#[tauri::command]
async fn clear_cache(state: State<'_, AppState>, group: CacheGroup) -> Result<Cleared, String> {
    let _work = state.activity.begin(Work::Request);
    let docker = engine::connect(&engine_socket(&state).await?).map_err(|e| e.to_string())?;
    cache::clear(&DockerCaches::new(docker), group)
        .await
        .map_err(|e| e.to_string())
}

/// What Settings and the dashboard show about updates of the app.
#[tauri::command]
fn update_state(state: State<'_, AppState>) -> UpdateView {
    state.updates.view()
}

#[tauri::command]
fn check_for_updates(state: State<'_, AppState>) {
    state.updates.request(Request::Check);
}

/// Installs the update once the jobs of this machine are done.
#[tauri::command]
fn install_update(state: State<'_, AppState>) {
    state.updates.request(Request::Install);
}

/// Takes new runs again although an update is waiting.
#[tauri::command]
fn keep_taking_runs(state: State<'_, AppState>) {
    state.updates.request(Request::KeepTakingRuns);
}

#[tauri::command]
fn set_automatic_updates(state: State<'_, AppState>, automatic: bool) -> Result<(), String> {
    let file = state.settings.lock().unwrap();
    let mut settings = file.load().map_err(|e| e.to_string())?;
    settings.automatic_updates = automatic;
    file.save(&settings).map_err(|e| e.to_string())?;
    state.updates.request(Request::SetAutomatic(automatic));
    Ok(())
}

#[tauri::command]
fn open_releases_page(app: AppHandle) -> Result<(), String> {
    open_in_browser(&app, RELEASES_PAGE)
}

struct EngineInUse {
    docker: bollard::Docker,
    /// Asked before anything is pulled, since the socket may lead to another engine afterwards.
    /// An engine that can't be told from others still runs jobs.
    id: Result<EngineId, String>,
    processor: Processor,
}

impl EngineInUse {
    /// The images of this engine, for downloading one.
    fn images<'a>(
        &self,
        state: &'a AppState,
        pulled_for: PulledFor,
    ) -> AppImages<'a, DockerImages> {
        AppImages {
            store: DockerImages::new(self.docker.clone()),
            pulls: &state.image_pulls,
            engine: self.id.clone(),
            processor: self.processor,
            pulled_for,
        }
    }
}

/// The engine chosen in Settings.
async fn engine_in_use(state: &AppState) -> Result<EngineInUse, String> {
    let socket = engine_socket(state).await?;
    let docker = engine::connect(&socket).map_err(|e| e.to_string())?;
    let (id, processor) = tokio::join!(
        engine::identify(&docker, &socket),
        Processor::of_engine(&docker)
    );
    Ok(EngineInUse {
        docker,
        id,
        processor,
    })
}

/// The socket of the engine chosen in Settings.
async fn engine_socket(state: &AppState) -> Result<String, String> {
    let choice = load_settings(state)?.engine;
    engine::resolve_answering(&choice, &detect_engines())
        .await
        .map_err(|e| e.to_string())
}

/// Acts on the worker's messages: pulls the image of each run `pick` approves, so the job can
/// start right away, and runs each job in its own container.
fn handle_worker_events(app: AppHandle, mut events: mpsc::UnboundedReceiver<WorkerEvent>) {
    tauri::async_runtime::spawn(async move {
        while let Some(event) = events.recv().await {
            log_events::worker_event(&event);
            app.state::<AppState>().guide.on_event(&event);
            announce_guide(&app);
            job_history::on_event(&app, &event);
            // Work counts from here on, not from when its task starts: the next event may be the
            // worker's word that nothing is left to do.
            let state = app.state::<AppState>();
            let activity = &state.activity;
            // Taken in by the updates once the work it brings counts.
            let news = event.clone();
            match event {
                WorkerEvent::Prepare(approval) => {
                    let work = activity.begin(Work::ImageDownload);
                    let app = app.clone();
                    tauri::async_runtime::spawn(async move {
                        let _work = work;
                        if let Err(error) = prepare_image(&app, &approval).await {
                            app_log::error(format_args!(
                                "could not pull the image for run {}: {error}",
                                approval.run_id
                            ));
                        }
                    });
                }
                WorkerEvent::Job(job) => {
                    let work = activity.begin(Work::Job);
                    let app = app.clone();
                    tauri::async_runtime::spawn(async move { run_job(&app, job, work).await });
                }
                // The guide and the history have taken these in.
                WorkerEvent::Ready { .. }
                | WorkerEvent::RunRefused(_)
                | WorkerEvent::JobStatus(_)
                | WorkerEvent::PauseState(_) => {}
            }
            state.updates.on_event(&news);
        }
    });
}

async fn prepare_image(app: &AppHandle, approval: &RunApproval) -> Result<(), String> {
    let state = app.state::<AppState>();
    let settings = load_settings(&state)?;
    let image = images::choose_image(
        approval.image.as_deref(),
        settings
            .repository_images
            .get(&approval.repository)
            .map(String::as_str),
    );
    let engine = engine_in_use(&state).await?;
    let images = engine.images(&state, PulledFor::Job);
    images
        .prepare(&image, &|_| {})
        .await
        .map_err(|e| e.to_string())?;
    Ok(())
}

/// The downloads of images, of which the window hears.
fn follow_image_pulls(app: &AppHandle, data_dir: &Path) -> ImagePulls {
    let app = app.clone();
    let own = PulledImagesFile::new(data_dir.join("images.json"));
    ImagePulls::new(own, move |change| {
        let event = match change {
            Change::Progress => "image-progress",
            Change::Ended => "images-changed",
        };
        let _ = app.emit(event, ());
    })
}

/// Runs one job in its container and tells the worker how it ended. `work` is the job itself.
async fn run_job(app: &AppHandle, job: JobAssignment, work: InProgress) {
    let state = app.state::<AppState>();
    let report = match (load_settings(&state), engine_in_use(&state).await) {
        (Ok(settings), Ok(engine)) => {
            let docker = engine.docker.clone();
            let image = images::choose_image(
                job.image.as_deref(),
                settings
                    .repository_images
                    .get(&job.repository)
                    .map(String::as_str),
            );
            log_events::job_starts(job.run_id, job.job_id, &image);
            let runner_version = state
                .runner_versions
                .latest()
                .await
                .map_err(|e| e.to_string());
            let (report, _) = executor::execute(
                &job,
                &image,
                runner_version,
                &state.workspaces,
                Engine {
                    images: &engine.images(&state, PulledFor::Job),
                    containers: &job_log::followed(&state, &docker, job.job_id),
                    caches: &DockerCaches::new(docker),
                },
            )
            .await;
            let _ = app.emit("caches-changed", ());
            report
        }
        (Err(error), _) | (_, Err(error)) => executor::JobReport {
            outcome: connection::JobOutcome::NotStarted,
            detail: error,
        },
    };
    log_events::job_ended(job.run_id, job.job_id, report.outcome, &report.detail);
    state
        .guide
        .job_ended(job.run_id, job.job_id, report.outcome, &report.detail);
    announce_guide(app);
    job_history::job_ended(app, &job, &report);
    job_log::keep(app, job.job_id);
    let finished = DeviceMessage::JobFinished {
        run_id: job.run_id,
        job_id: job.job_id,
        outcome: report.outcome,
        detail: Some(ReportDetail::new(&report.detail, &Platform::current().home)),
    };
    let _ = state
        .to_worker
        .send(Outgoing::report(finished, &state.activity));
    // The report counts before the job stops counting, so the app is never idle in between.
    drop(work);
}

fn load_settings(state: &AppState) -> Result<Settings, String> {
    state
        .settings
        .lock()
        .unwrap()
        .load()
        .map_err(|e| e.to_string())
}

fn detect_engines() -> Vec<engine::DetectedEngine> {
    engine::detect(&Platform::current(), engine::socket_exists)
}

/// A value from the environment, for trying the app with another worker or App.
fn setting(name: &str, default: &str) -> String {
    std::env::var(name).unwrap_or_else(|_| default.into())
}

fn main() {
    tauri::Builder::default()
        // First, so a deep link opened while the app runs reaches the running instance.
        .plugin(tauri_plugin_single_instance::init(|app, _args, _cwd| {
            show_dashboard(app);
        }))
        .plugin(tauri_plugin_deep_link::init())
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_clipboard_manager::init())
        .plugin(tauri_plugin_updater::Builder::new().build())
        .setup(|app| set_up(app.handle()))
        .on_window_event(on_window_event)
        .invoke_handler(commands())
        .build(tauri::generate_context!())
        .expect("error while running backyard-ci")
        .run(on_run_event);
}

/// Everything that the window can ask for.
fn commands() -> impl Fn(Invoke) -> bool {
    tauri::generate_handler![
        dashboard,
        start_link,
        unlink,
        refresh_links,
        check_workflows,
        propose_workflow,
        edit_workflow_on_github,
        preview_for_claude,
        ask_claude,
        cancel_claude,
        edit_claude_proposal_on_github,
        create_workflow_on_github,
        pull_request_access,
        start_pull_request_sign_in,
        finish_pull_request_sign_in,
        cancel_pull_request_sign_in,
        enter_code_on_github,
        open_access_page,
        open_pull_request,
        sign_out_of_pull_requests,
        engine_status,
        set_engine,
        set_repository_image,
        image_cache,
        image_catalogue,
        image_pulls,
        download_image,
        cancel_image_download,
        prune_images,
        cache_sizes,
        clear_cache,
        job_history::job_history,
        job_log::job_logs,
        job_log::job_log,
        job_log::earlier_log_lines,
        job_log::log_lines_from,
        job_log::search_log,
        job_log::first_log_error,
        job_log::failure_summary,
        job_log::github_run_jobs,
        job_log::open_github_log,
        job_log::copy_failure_summary,
        job_log::copy_log_step,
        job_log::export_log,
        job_log::saved_logs,
        job_log::set_log_days,
        job_log::delete_saved_logs,
        notifications::notification_settings,
        notifications::set_notifications,
        notifications::open_notification_settings,
        notifications::take_job_to_open,
        guide,
        show_guide,
        choose_guide_repository,
        fetch_default_image,
        engine_options,
        start_engine,
        open_install_page,
        open_on_github,
        update_state,
        check_for_updates,
        install_update,
        keep_taking_runs,
        set_automatic_updates,
        open_releases_page,
        problem_report::prepare_problem_report,
        problem_report::save_problem_report,
        problem_report::log_failure
    ]
}

/// Brings up the parts of the app, connects to the worker and opens the window.
fn set_up(app: &AppHandle) -> Result<(), Box<dyn std::error::Error>> {
    let data_dir = app.path().app_data_dir()?;
    // First, so that the log also has why the app couldn't start.
    start_log(app, &data_dir);
    let key = Arc::new(device_key::load_or_create(
        &keychain::Keychain::device_key()?,
    )?);
    let worker_url = Url::parse(&setting("BACKYARD_CI_WORKER_URL", DEFAULT_WORKER_URL))?;
    let worker = WorkerClient::new(worker_url);
    let connect_url = worker.connect_url(&key.device_id());
    let (status_tx, status) = watch::channel(ConnectionStatus::Offline);
    let (events_tx, events) = mpsc::unbounded_channel();
    let (to_worker, outgoing) = mpsc::unbounded_channel();

    let (state, keep_window_closed) =
        app_state(app, &data_dir, &key, worker, status.clone(), to_worker)?;
    let connect_now = state.connect_now.clone();
    let update_view = state.updates.watch();
    app.manage(ProblemReports::default());
    app.manage(state);

    tauri::async_runtime::spawn(connection::run(
        connect_url,
        key,
        ConnectionSettings::default(),
        status_tx,
        events_tx,
        outgoing,
        connect_now,
    ));
    notifications::start(app)?;
    handle_worker_events(app.clone(), events);
    log_engine(app.clone());
    job_log::tidy_regularly(app.clone());
    let tray = Arc::new(tray::Tray::build(app)?);
    report_status(app.clone(), status, tray.clone());
    report_updates(app.clone(), update_view, tray);
    if !keep_window_closed {
        show_dashboard(app);
    }
    follow_deep_links(app)
}

fn start_log(app: &AppHandle, data_dir: &Path) {
    app_log::start(data_dir, &Platform::current().home);
    app_log::info(format_args!(
        "Backyard {} started on {}",
        app.package_info().version,
        system::name()
    ));
}

/// Loads what the app keeps and starts looking for updates. Also returns whether the window stays
/// closed, as it was before an update restarted the app.
fn app_state(
    app: &AppHandle,
    data_dir: &Path,
    key: &Arc<DeviceKey>,
    worker: WorkerClient,
    status: watch::Receiver<ConnectionStatus>,
    to_worker: mpsc::UnboundedSender<Outgoing>,
) -> Result<(AppState, bool), Box<dyn std::error::Error>> {
    let app_slug = setting("BACKYARD_CI_APP_SLUG", DEFAULT_APP_SLUG);
    let pull_requests = PullRequests::new(
        &setting("BACKYARD_CI_PULL_REQUEST_CLIENT_ID", PULL_REQUEST_CLIENT_ID),
        Endpoints::default(),
        Arc::new(keychain::Keychain::pull_request_tokens()?),
    );
    let links = LinksFile::new(data_dir.join("links.json"));
    let settings = SettingsFile::new(data_dir.join("settings.json"));
    let guide = load_guide(data_dir, &links);
    let setup = update_setup(app, data_dir, &settings, status.clone(), to_worker.clone());
    let keep_window_closed = setup.last.keep_window_closed;
    let activity = setup.activity.clone();
    let (updates, updater) = start_updates(app, setup);
    let job_logs = Arc::<JobLogs>::default();
    let state = AppState {
        linker: Linker::new(key.clone(), worker, InstallFlow::new(app_slug), links),
        pull_requests,
        pull_request_app_slug: setting("BACKYARD_CI_PULL_REQUEST_APP_SLUG", PULL_REQUEST_APP_SLUG),
        claude: Claude::default(),
        accepted_proposals: AcceptedProposals::default(),
        device_id: key.device_id(),
        status,
        settings: Mutex::new(settings),
        image_pulls: follow_image_pulls(app, data_dir),
        guide,
        history: JobHistory::load(data_dir.join("jobs.json"), now_ms()),
        logs: LogArchive::new(job_logs.clone(), data_dir.join("logs")),
        log_downloads: Downloads::default(),
        job_logs,
        runner_versions: RunnerVersions::new(Url::parse(LATEST_RELEASE_URL)?),
        workspaces: WorkspaceLeases::default(),
        to_worker,
        activity,
        connect_now: Arc::new(Notify::new()),
        updates,
        updater,
    };
    Ok((state, keep_window_closed))
}

fn load_guide(data_dir: &Path, links: &LinksFile) -> Guide {
    // Links that can't be read were there once, so this isn't someone new.
    let has_links = links.load().map_or(true, |links| !links.is_empty());
    Guide::load(data_dir.join("guide.json"), has_links)
}

/// What the search for updates needs, with how the last update ended.
fn update_setup(
    app: &AppHandle,
    data_dir: &Path,
    settings: &SettingsFile,
    status: watch::Receiver<ConnectionStatus>,
    to_worker: mpsc::UnboundedSender<Outgoing>,
) -> updates::Setup {
    let current_version = &app.package_info().version;
    let record = RecordFile::new(data_dir.join("update.json"));
    updates::Setup {
        current_version: current_version.to_string(),
        // Without readable settings, nothing says that the user wants this.
        automatic: settings.load().is_ok_and(|s| s.automatic_updates),
        last: record.finish(current_version),
        record,
        activity: Activity::default(),
        status,
        to_worker,
    }
}

/// Completes the links that the app is opened with, now and later.
fn follow_deep_links(app: &AppHandle) -> Result<(), Box<dyn std::error::Error>> {
    #[cfg(any(windows, target_os = "linux"))]
    if let Err(error) = register_links(app) {
        app_log::error(format_args!(
            "could not register the backyard-ci:// scheme: {error}"
        ));
    }
    let deep_links = app.clone();
    app.deep_link().on_open_url(move |event| {
        complete_links(&deep_links, event.urls());
    });
    if let Some(urls) = app.deep_link().get_current()? {
        complete_links(app, urls);
    }
    Ok(())
}

fn on_window_event(window: &Window, event: &WindowEvent) {
    match event {
        // Closing the window keeps the app running in the tray, so jobs keep running.
        WindowEvent::CloseRequested { api, .. } => {
            api.prevent_close();
            let _ = window.hide();
            let _ = window.app_handle().emit("window-shown", false);
        }
        WindowEvent::Focused(_) => {
            // Windows can get the focus before the state is there.
            let state = window.app_handle().try_state::<AppState>();
            if let Some(updater) = state.as_ref().and_then(|state| state.updater.as_ref()) {
                updater.note_window_use();
            }
        }
        _ => {}
    }
}

fn on_run_event(app: &AppHandle, event: RunEvent) {
    // Quitting ends the app without cleaning up. Claude Code would go on by itself, and the
    // logs of the running jobs would be lost.
    if let RunEvent::Exit = event {
        if let Some(state) = app.try_state::<AppState>() {
            state.claude.cancel();
            state.logs.keep_all();
        }
        app_log::info("Backyard ends");
        app_log::flush();
    }
}

/// Makes the system open `backyard-ci://` links with this app.
#[cfg(any(windows, target_os = "linux"))]
fn register_links(app: &AppHandle) -> Result<(), Box<dyn std::error::Error>> {
    app.deep_link().register_all()?;
    #[cfg(target_os = "linux")]
    if let Some(program) = std::env::current_exe()?.file_name() {
        // Where the plugin has just written it.
        let name = format!("{}-handler.desktop", program.to_string_lossy());
        let file = app.path().data_dir()?.join("applications").join(name);
        backyard_core::link_handler::remove_needless_quotes(&file)?;
    }
    Ok(())
}

/// Starts looking for updates, unless this app can't be updated.
fn start_updates(
    app: &AppHandle,
    setup: updates::Setup,
) -> (Updates, Option<Arc<updater::PluginUpdater<Wry>>>) {
    let updatable = if updater::has_public_key(app) {
        updater::Installed::find().ok_or(OffReason::NotInstalled)
    } else {
        Err(OffReason::NoKey)
    };
    let installed = match updatable {
        Ok(installed) => installed,
        Err(reason) => {
            let updates = Updates::off(&setup.current_version, setup.automatic, reason);
            return (updates, None);
        }
    };
    let updater = Arc::new(updater::PluginUpdater::new(app.clone(), installed));
    let (updates, service) = updates::Service::new(updater.clone(), setup);
    tauri::async_runtime::spawn(service.run());
    (updates, Some(updater))
}

/// Mirrors the state of an update to the tray and the window.
fn report_updates(app: AppHandle, mut view: watch::Receiver<UpdateView>, tray: Arc<tray::Tray>) {
    tauri::async_runtime::spawn(async move {
        loop {
            let current = view.borrow_and_update().clone();
            let _ = tray.show_update(current.tray_label().as_deref());
            let _ = app.emit("update-changed", current);
            if view.changed().await.is_err() {
                return;
            }
        }
    });
}

/// Mirrors the connection status to the tray and the dashboard.
fn report_status(
    app: AppHandle,
    mut status: watch::Receiver<ConnectionStatus>,
    tray: Arc<tray::Tray>,
) {
    tauri::async_runtime::spawn(async move {
        loop {
            let current = *status.borrow_and_update();
            let _ = tray.show(current);
            let _ = app.emit("status-changed", current);
            if status.changed().await.is_err() {
                return;
            }
        }
    });
}

/// Confirms `backyard-ci://linked` deep links and tells the dashboard how it went.
fn complete_links(app: &AppHandle, urls: Vec<Url>) {
    for url in urls {
        let app = app.clone();
        tauri::async_runtime::spawn(async move {
            let state = app.state::<AppState>();
            let _work = state.activity.begin(Work::Request);
            match state.linker.complete(url.as_str(), now_ms()).await {
                Ok(links) => {
                    state.connect_now.notify_one();
                    announce_guide(&app);
                    let _ = app.emit("links-changed", links);
                }
                Err(error) => {
                    app_log::warn(format_args!("could not link: {error}"));
                    let _ = app.emit("link-error", error.to_string());
                }
            }
            show_dashboard(&app);
        });
    }
}

fn show_dashboard(app: &AppHandle) {
    if let Some(window) = app.get_webview_window("main") {
        let _ = window.show();
        let _ = window.unminimize();
        let _ = window.set_focus();
        let _ = app.emit("window-shown", true);
    }
}

fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|elapsed| elapsed.as_millis() as u64)
        .unwrap_or(0)
}
