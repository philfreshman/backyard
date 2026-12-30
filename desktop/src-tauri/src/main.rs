// Hide the console window on Windows release builds.
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod added_images;
#[cfg(target_os = "linux")]
mod browser;
mod job_history;
mod job_log;
mod keychain;
mod nightly_updates;
mod notifications;
mod problem_report;
mod save_window;
mod space_limit;
mod tray;
mod updater;

use backyard_core::activity::{Activity, Work};
use backyard_core::app_log;
use backyard_core::cache::{self, AppCaches, CacheGroup, CacheSizes, Cleared, DockerCaches};
use backyard_core::cache_dates::CacheDates;
use backyard_core::claude::{AcceptedProposals, AskOutcome, Claude, PreviewOutcome};
use backyard_core::connection::{self, ConnectionSettings, ConnectionStatus, Outgoing};
use backyard_core::device_key::{self, DeviceKey};
use backyard_core::engine::{self, EngineChoice, EngineKind, EngineStatus, Platform};
use backyard_core::engine_start::{self, EngineOption};
use backyard_core::github_log::Downloads;
use backyard_core::github_page::{AccessPage, RepositoryPage};
use backyard_core::guide::{ChosenRepository, Guide, GuideSnapshot, GuideView};
use backyard_core::history::JobHistory;
use backyard_core::image_catalogue::{self, CatalogueView};
use backyard_core::image_check::ImageChecks;
use backyard_core::image_pulls::{self, AppImages, ImagePulls, PulledFor, PullsView};
use backyard_core::image_updates::ImageUpdate;
use backyard_core::image_use::{ImageUses, UsedImages, UsingJob};
use backyard_core::images::{self, Deletion, DockerImages, Pruned, PulledImagesFile};
use backyard_core::install::InstallFlow;
use backyard_core::jobs::{self, DockerEngines, EngineInUse, Engines, Jobs};
use backyard_core::linking::Linker;
use backyard_core::links::{LinkedInstallation, LinksFile};
use backyard_core::log_archive::LogArchive;
use backyard_core::log_events;
use backyard_core::problem_report::ProblemReports;
use backyard_core::pull_request::{
    Endpoints, PullRequestAccess, PullRequestAnswer, PullRequests, SignInEnd,
};
use backyard_core::runner_version::{RunnerVersions, LATEST_RELEASE_URL};
use backyard_core::settings::{Settings, SettingsFile};
use backyard_core::space_limit::{SpaceLimit, SpaceWakes};
use backyard_core::system;
use backyard_core::updates::{self, OffReason, RecordFile, Request, UpdateView, Updates};
use backyard_core::worker_client::{WorkerClient, DEFAULT_WORKER_URL};
use backyard_core::workflow::{RepositoryCheck, Starter};
use backyard_core::workflow_create::Creation;
use backyard_core::workflow_edit::{Handover, PreparedEdit, SetupAnswer, WorkflowChoice};
use serde::Serialize;
use std::collections::BTreeMap;
use std::path::Path;
use std::sync::Arc;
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
    settings: SettingsFile,
    /// Every download of an image, and which images are the app's own: the only ones it prunes.
    image_pulls: Arc<ImagePulls>,
    caches: Arc<AppCaches>,
    space_limit: Arc<SpaceLimit<DockerEngines>>,
    image_checks: ImageChecks,
    guide: Arc<Guide>,
    history: Arc<JobHistory>,
    logs: Arc<LogArchive>,
    log_downloads: Downloads,
    jobs: Arc<Jobs<DockerEngines>>,
    /// What a restart for an update has to wait for.
    activity: Activity,
    /// Ends the wait before the next connection attempt.
    connect_now: Arc<Notify>,
    updates: Arc<Updates>,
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
    suggested_images: Vec<String>,
    /// The repositories that get no suggestion for their image any more, lowercase.
    dismissed_images: Vec<String>,
}

#[tauri::command]
fn dashboard(state: State<'_, AppState>) -> Result<Dashboard, String> {
    let settings = load_settings(&state)?;
    Ok(Dashboard {
        status: *state.status.borrow(),
        device_id: state.device_id.clone(),
        links: state.linker.links().map_err(|e| e.to_string())?,
        repository_images: settings.repository_images,
        default_image: images::DEFAULT_IMAGE,
        suggested_images: images::suggested_images(&settings.added_images),
        dismissed_images: settings.dismissed_images,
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
    let images = engine.images(&state.image_pulls, PulledFor::Guide);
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
    state
        .settings
        .change(|settings| {
            settings.engine = choice.clone();
            Ok(())
        })
        .map_err(|e| e.to_string())?;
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
    let settings = state
        .settings
        .change(|settings| Ok(settings.set_repository_image(&repository, image.as_deref())?))
        .map_err(|e| e.to_string())?;
    Ok(settings.repository_images)
}

/// Remembers that the user doesn't want a suggestion for this repository's image, and returns all
/// such repositories.
#[tauri::command]
fn dismiss_image_suggestion(
    state: State<'_, AppState>,
    repository: String,
) -> Result<Vec<String>, String> {
    let settings = state
        .settings
        .change(|settings| {
            settings.dismiss_image(&repository);
            Ok(())
        })
        .map_err(|e| e.to_string())?;
    Ok(settings.dismissed_images)
}

#[tauri::command]
async fn image_cache(state: State<'_, AppState>) -> Result<UsedImages, String> {
    let engine = engine_in_use(&state).await?;
    let id = engine.id.clone()?;
    let images = engine.images(&state.image_pulls, PulledFor::User);
    let own = images.own_images().await.map_err(|e| e.to_string())?;
    let cache = images.store.cache(&own).await.map_err(|e| e.to_string())?;
    let settings = load_settings(&state)?;
    let links = state.linker.links().map_err(|e| e.to_string())?;
    let jobs = state.history.view(now_ms()).jobs;
    let last_used = state.image_pulls.last_used(&id);
    let last_used = last_used.map_err(|e| e.to_string())?;
    Ok(ImageUses::new(&settings, &links, &jobs, &last_used).of(cache))
}

/// The images that the app offers and those that the user added, and which of them are there.
#[tauri::command]
async fn image_catalogue(state: State<'_, AppState>) -> Result<CatalogueView, String> {
    let added = load_settings(&state)?.added_images;
    let without_engine = |problem| image_catalogue::view_without_engine(problem, &added);
    let engine = match engine_in_use(&state).await {
        Ok(engine) => engine,
        Err(problem) => return Ok(without_engine(problem)),
    };
    let processor = engine.processor;
    let images = engine.images(&state.image_pulls, PulledFor::User);
    let view = image_catalogue::view(&images, processor, &added).await;
    Ok(view.unwrap_or_else(|error| without_engine(error.to_string())))
}

/// The downloads of images that are running. Doesn't ask the engine, which can be slow while it
/// unpacks one.
#[tauri::command]
fn image_pulls(state: State<'_, AppState>) -> PullsView {
    state.image_pulls.view()
}

/// Downloads an image of the list. Ends with the download, also with one that failed or was
/// cancelled.
#[tauri::command]
async fn download_image(state: State<'_, AppState>, reference: String) -> Result<(), String> {
    let settings = load_settings(&state)?;
    let name = image_catalogue::listed_name(&reference, &settings.added_images)
        .ok_or_else(|| format!("{reference} is not in the list of images"))?;
    let _work = state.activity.begin(Work::ImageDownload);
    let images = images_with_login(&state).await?;
    images.download(&name).await;
    Ok(())
}

#[tauri::command]
fn cancel_image_download(state: State<'_, AppState>, id: u64) {
    state.image_pulls.cancel(id);
}

/// Which of the images that the app downloaded have a newer version. Can ask their registries.
#[tauri::command]
async fn image_updates(state: State<'_, AppState>) -> Result<Vec<ImageUpdate>, String> {
    let _work = state.activity.begin(Work::ImageDownload);
    let images = images_with_login(&state).await?;
    images.updates(now_ms()).await.map_err(|e| e.to_string())
}

/// Downloads the newer version of an image. `false` if there was nothing to update.
#[tauri::command]
async fn update_image(state: State<'_, AppState>, id: String) -> Result<bool, String> {
    let _work = state.activity.begin(Work::ImageDownload);
    let images = images_with_login(&state).await?;
    let updated = images.update_image(&id, now_ms()).await;
    updated.map_err(|e| e.to_string())
}

/// Removes the images the app pulled that no container uses.
#[tauri::command]
async fn prune_images(app: AppHandle, state: State<'_, AppState>) -> Result<Pruned, String> {
    let _work = state.activity.begin(Work::Request);
    let engine = engine_in_use(&state).await?;
    let images = engine.images(&state.image_pulls, PulledFor::User);
    let pruned = images.prune().await;
    space_limit::announce(&app);
    pruned.map_err(|e| e.to_string())
}

/// Deletes one image that the app pulled, unless a job or another container uses it.
#[tauri::command]
async fn delete_image(
    app: AppHandle,
    state: State<'_, AppState>,
    id: String,
) -> Result<Deletion<UsingJob>, String> {
    let _work = state.activity.begin(Work::Request);
    let engine = engine_in_use(&state).await?;
    let images = engine.images(&state.image_pulls, PulledFor::User);
    let deletion = images.delete(&id).await;
    space_limit::announce(&app);
    let deletion = deletion.map_err(|e| e.to_string())?;
    Ok(deletion.map_jobs(|job_id| UsingJob::find(job_id, &state.history)))
}

/// Disk use of the repositories' cache volumes.
#[tauri::command]
async fn cache_sizes(state: State<'_, AppState>) -> Result<CacheSizes, String> {
    let socket = engine_socket(&state).await?;
    let docker = engine::connect(&socket).map_err(|e| e.to_string())?;
    let caches = DockerCaches::new(docker).with_sizes_from(&socket);
    cache::sizes(&caches).await.map_err(|e| e.to_string())
}

/// Removes a group's cache volumes, except those a job needs.
#[tauri::command]
async fn clear_cache(
    app: AppHandle,
    state: State<'_, AppState>,
    group: CacheGroup,
) -> Result<Cleared, String> {
    let _work = state.activity.begin(Work::Request);
    let docker = engine::connect(&engine_socket(&state).await?).map_err(|e| e.to_string())?;
    let caches = DockerCaches::new(docker);
    let cleared = cache::clear(&caches, &state.caches.holds, group).await;
    space_limit::announce(&app);
    cleared.map_err(|e| e.to_string())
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
    state
        .settings
        .change(|settings| {
            settings.automatic_updates = automatic;
            Ok(())
        })
        .map_err(|e| e.to_string())?;
    state.updates.request(Request::SetAutomatic(automatic));
    Ok(())
}

#[tauri::command]
fn open_releases_page(app: AppHandle) -> Result<(), String> {
    open_in_browser(&app, RELEASES_PAGE)
}

/// The images of the engine in use, for something that the user asked for. A login to a registry may
/// be used for those that they chose.
async fn images_with_login(state: &AppState) -> Result<AppImages<'_, DockerImages>, String> {
    let settings = load_settings(state)?;
    let engine = engine_in_use(state).await?;
    let images = engine.images(&state.image_pulls, PulledFor::User);
    Ok(images.with_login_for(&settings.chosen_images()))
}

/// The engine chosen in Settings.
async fn engine_in_use(state: &AppState) -> Result<EngineInUse<DockerEngines>, String> {
    let choice = load_settings(state)?.engine;
    DockerEngines.in_use(&choice).await
}

/// The socket of the engine chosen in Settings.
async fn engine_socket(state: &AppState) -> Result<String, String> {
    let choice = load_settings(state)?.engine;
    engine::find_answering(&choice)
        .await
        .map_err(|e| e.to_string())
}

/// The downloads of images, of which the window hears.
fn follow_image_pulls(app: &AppHandle, data_dir: &Path, space: SpaceWakes) -> ImagePulls {
    let app = app.clone();
    let own = PulledImagesFile::new(data_dir.join("images.json"));
    ImagePulls::new(own, move |change| {
        let event = match change {
            image_pulls::Change::Progress => "image-progress",
            image_pulls::Change::Ended => "images-changed",
            image_pulls::Change::Released => return space.apply(),
        };
        let _ = app.emit(event, ());
    })
}

/// The jobs, of whose changes the window hears.
fn follow_jobs(app: &AppHandle, setup: jobs::Setup<DockerEngines>) -> Jobs<DockerEngines> {
    let app = app.clone();
    Jobs::new(setup, move |change| match change {
        jobs::Change::Guide => announce_guide(&app),
        jobs::Change::History => job_history::announce(&app),
        jobs::Change::Logs => job_log::announce(&app),
        jobs::Change::Caches => {
            let _ = app.emit("caches-changed", ());
        }
    })
}

fn load_settings(state: &AppState) -> Result<Settings, String> {
    state.settings.load().map_err(|e| e.to_string())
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
        dismiss_image_suggestion,
        image_cache,
        image_catalogue,
        image_pulls,
        download_image,
        cancel_image_download,
        image_updates,
        update_image,
        added_images::add_image,
        added_images::cancel_image_check,
        added_images::remove_added_image,
        prune_images,
        delete_image,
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
        nightly_updates::automatic_image_updates,
        nightly_updates::set_automatic_image_updates,
        space_limit::space_limit,
        space_limit::preview_max_space,
        space_limit::set_max_space,
        space_limit::tight_download,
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
    let jobs = state.jobs.clone();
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
    tauri::async_runtime::spawn(jobs.follow(events));
    log_engine(app.clone());
    job_log::tidy_regularly(app.clone());
    nightly_updates::run_regularly(app.clone());
    space_limit::run(app);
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
    let guide = Arc::new(load_guide(data_dir, &links));
    let setup = update_setup(app, data_dir, &settings, status.clone(), to_worker.clone());
    let keep_window_closed = setup.last.keep_window_closed;
    let activity = setup.activity.clone();
    let (updates, updater) = start_updates(app, setup);
    let updates = Arc::new(updates);
    let space = SpaceWakes::default();
    let image_pulls = Arc::new(follow_image_pulls(app, data_dir, space.clone()));
    let cache_dates = CacheDates::new(data_dir.join("caches.json"));
    let caches = Arc::new(AppCaches::new(cache_dates));
    let history = Arc::new(JobHistory::load(data_dir.join("jobs.json"), now_ms()));
    let logs = Arc::new(LogArchive::new(Arc::default(), data_dir.join("logs")));
    let settings_of = app.clone();
    let jobs = jobs::Setup {
        engines: DockerEngines,
        settings: Box::new(move || load_settings(&settings_of.state::<AppState>())),
        guide: guide.clone(),
        history: history.clone(),
        logs: logs.clone(),
        image_pulls: image_pulls.clone(),
        caches: caches.clone(),
        space: space.clone(),
        runner_versions: latest_runner()?,
        activity: activity.clone(),
        updates: updates.clone(),
        to_worker,
        home: Platform::current().home,
        now: now_ms,
    };
    let space_limit = space_limit::follow(app, image_pulls.clone(), caches.clone(), space);
    let state = AppState {
        linker: Linker::new(key.clone(), worker, InstallFlow::new(app_slug), links),
        pull_requests,
        pull_request_app_slug: setting("BACKYARD_CI_PULL_REQUEST_APP_SLUG", PULL_REQUEST_APP_SLUG),
        claude: Claude::default(),
        accepted_proposals: AcceptedProposals::default(),
        device_id: key.device_id(),
        status,
        settings,
        image_pulls,
        caches,
        space_limit: Arc::new(space_limit),
        image_checks: ImageChecks::new(latest_runner()?),
        guide,
        history,
        logs,
        log_downloads: Downloads::default(),
        jobs: Arc::new(follow_jobs(app, jobs)),
        activity,
        connect_now: Arc::new(Notify::new()),
        updates,
        updater,
    };
    Ok((state, keep_window_closed))
}

/// Asks GitHub for the newest version of the runner.
fn latest_runner() -> Result<RunnerVersions, url::ParseError> {
    Ok(RunnerVersions::new(Url::parse(LATEST_RELEASE_URL)?))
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
