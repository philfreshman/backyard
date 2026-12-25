//! Follows and keeps the logs of the jobs and shows them to the window. The errors here have no log
//! text in them, because the window reports them to the app's log.

use crate::{copy_text, load_settings, now_ms, save_window, AppState};
use backyard_core::activity::Work;
use backyard_core::executor::DockerContainers;
use backyard_core::github_log::{self, GithubLogError, RunAttempt, RunJobs};
use backyard_core::job_log::{DockerLogs, EarlierLines, Followed, JobLogView, WantedLines};
use backyard_core::log_archive::{
    FailureSummary, LogError, LogPart, Place, SavedSize, StepHits, MAX_TOTAL_BYTES,
};
use backyard_core::settings::LOG_DAYS_CHOICES;
use bollard::Docker;
use serde::Serialize;
use std::time::Duration;
use tauri::async_runtime::spawn_blocking;
use tauri::{AppHandle, Emitter, Manager, State, WebviewWindow};

/// How often logs that got too old are deleted while the app runs.
const TIDY_INTERVAL: Duration = Duration::from_secs(60 * 60);

/// The jobs whose log the window can show.
#[tauri::command(async)]
pub fn job_logs(state: State<'_, AppState>) -> Vec<u64> {
    state.logs.job_ids()
}

/// The steps of a job, and the lines of one of them.
#[tauri::command(async)]
pub fn job_log(
    state: State<'_, AppState>,
    job_id: u64,
    wanted: WantedLines,
) -> Result<JobLogView, String> {
    state.logs.view(job_id, wanted).map_err(to_text)
}

/// The lines just before number `before`.
#[tauri::command(async)]
pub fn earlier_log_lines(
    state: State<'_, AppState>,
    job_id: u64,
    step: usize,
    before: u64,
) -> Result<EarlierLines, String> {
    let lines = state.logs.earlier(job_id, step, before);
    lines.map_err(to_text)
}

/// The lines from number `from` on.
#[tauri::command(async)]
pub fn log_lines_from(
    state: State<'_, AppState>,
    job_id: u64,
    step: usize,
    from: u64,
) -> Result<LogPart, String> {
    let part = state.logs.lines_from(job_id, step, from);
    part.map_err(to_text)
}

/// The lines of all steps that have this text.
#[tauri::command(async)]
pub fn search_log(
    state: State<'_, AppState>,
    job_id: u64,
    text: String,
) -> Result<Vec<StepHits>, String> {
    state.logs.search(job_id, &text).map_err(to_text)
}

#[tauri::command(async)]
pub fn first_log_error(state: State<'_, AppState>, job_id: u64) -> Result<Option<Place>, String> {
    state.logs.first_error(job_id).map_err(to_text)
}

/// What went wrong in a job, or nothing if it isn't known to have failed.
#[tauri::command]
pub async fn failure_summary(
    app: AppHandle,
    job_id: u64,
) -> Result<Option<FailureSummary>, String> {
    // Looking for secrets in a long step takes a while, and the jobs need the threads that wait for
    // nothing.
    let summary = spawn_blocking(move || {
        let state = app.state::<AppState>();
        let Some(job) = state.history.job(job_id) else {
            // Its log can only be one from GitHub.
            return Ok(state.logs.github_failure_summary(job_id));
        };
        state.logs.failure_summary(&job)
    });
    summary.await.map_err(|e| e.to_string())?.map_err(to_text)
}

/// The jobs of a run that went to GitHub.
#[tauri::command]
pub async fn github_run_jobs(
    state: State<'_, AppState>,
    run: RunAttempt,
) -> Result<RunJobs, String> {
    let jobs = state.linker.run_jobs(&run, now_ms()).await;
    jobs.map_err(|error| error.to_string())
}

/// Downloads the log of a job that ran on GitHub. The other commands can show it from then on.
#[tauri::command]
pub async fn open_github_log(
    app: AppHandle,
    state: State<'_, AppState>,
    repository: String,
    job_id: u64,
) -> Result<(), String> {
    let _work = state.activity.begin(Work::Request);
    let request = state.logs.begin_github_log();
    let download = github_log::fetch(
        &state.linker,
        &state.log_downloads,
        &repository,
        job_id,
        now_ms,
    );
    let log = state.logs.while_wanted(request, download).await;
    let log = log.unwrap_or(Err(GithubLogError::Stopped));
    let log = log.map_err(|error| error.to_string())?;
    // Looking for secrets in a long log takes a while, and the jobs need the threads that wait for
    // nothing.
    spawn_blocking(move || app.state::<AppState>().logs.show_from_github(request, log))
        .await
        .map_err(|error| error.to_string())
}

/// Copies the summary as the window shows it, so that nothing else can end up in the clipboard.
#[tauri::command(async)]
pub fn copy_failure_summary(app: AppHandle, text: String) -> Result<(), String> {
    copy_text(&app, text).map_err(|error| format!("The summary couldn't be copied: {error}"))
}

/// Copies all lines of one step as plain text.
#[tauri::command(async)]
pub fn copy_log_step(
    app: AppHandle,
    state: State<'_, AppState>,
    job_id: u64,
    step: usize,
) -> Result<(), String> {
    let text = state.logs.step_text(job_id, step).map_err(to_text)?;
    copy_text(&app, text).map_err(|error| format!("The step couldn't be copied: {error}"))
}

/// Saves the whole log as a text file where the user wants it. Returns the name of the file, or
/// nothing if the user cancelled.
#[tauri::command]
pub async fn export_log(window: WebviewWindow, job_id: u64) -> Result<Option<String>, String> {
    let app = window.app_handle().clone();
    // A long log takes about a second, and the jobs need the threads that wait for nothing.
    let text = spawn_blocking(move || app.state::<AppState>().logs.text(job_id))
        .await
        .map_err(|e| e.to_string())?
        .map_err(to_text)?;
    save_window::save_text(window, format!("backyard-log-{job_id}.txt"), text)
        .await
        .map_err(|error| format!("The log couldn't be exported: {error}"))
}

/// What the settings show about the saved logs.
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SavedLogsView {
    days: u32,
    choices: [u32; LOG_DAYS_CHOICES.len()],
    max_bytes: u64,
    size: SavedSize,
}

#[tauri::command(async)]
pub fn saved_logs(state: State<'_, AppState>) -> Result<SavedLogsView, String> {
    Ok(SavedLogsView {
        days: load_settings(&state)?.keep_logs_days,
        choices: LOG_DAYS_CHOICES,
        max_bytes: MAX_TOTAL_BYTES,
        size: state.logs.saved_size().map_err(|e| e.to_string())?,
    })
}

/// Sets for how many days logs stay, and deletes those that are older right away.
#[tauri::command(async)]
pub fn set_log_days(app: AppHandle, state: State<'_, AppState>, days: u32) -> Result<(), String> {
    {
        let file = state.settings.lock().unwrap();
        let mut settings = file.load().map_err(|e| e.to_string())?;
        settings.set_log_days(days).map_err(|e| e.to_string())?;
        file.save(&settings).map_err(|e| e.to_string())?;
    }
    tidy(&app);
    Ok(())
}

/// Deletes the logs of all jobs that are over.
#[tauri::command(async)]
pub fn delete_saved_logs(app: AppHandle, state: State<'_, AppState>) -> Result<(), String> {
    let deleted = state.logs.delete_saved();
    announce(&app);
    deleted.map_err(|e| e.to_string())
}

fn to_text(error: LogError) -> String {
    error.to_string()
}

/// The engine's containers, with the log of this job followed.
pub fn followed(
    state: &AppState,
    docker: &Docker,
    job_id: u64,
) -> Followed<DockerContainers, DockerLogs> {
    Followed::new(
        DockerContainers::new(docker.clone()),
        DockerLogs::new(docker.clone()),
        state.job_logs.clone(),
        job_id,
    )
}

/// Saves the log of a job that is over, without anybody waiting for it.
pub fn keep(app: &AppHandle, job_id: u64) {
    // An update must not restart the app in between.
    let work = app.state::<AppState>().activity.begin(Work::Request);
    let app = app.clone();
    spawn_blocking(move || {
        let _work = work;
        app.state::<AppState>().logs.keep(job_id);
        tidy(&app);
    });
}

/// Deletes logs that got too old, now and again and again while the app runs.
pub fn tidy_regularly(app: AppHandle) {
    tauri::async_runtime::spawn(async move {
        let mut hours = tokio::time::interval(TIDY_INTERVAL);
        loop {
            hours.tick().await;
            let app = app.clone();
            let _ = spawn_blocking(move || tidy(&app)).await;
        }
    });
}

fn tidy(app: &AppHandle) {
    let state = app.state::<AppState>();
    // Without readable settings nobody knows how long the user wants to keep them.
    let settings = load_settings(&state).ok();
    let days = settings.map(|settings| settings.keep_logs_days);
    state.logs.tidy(&state.history, days, now_ms());
    announce(app);
}

/// The list of the jobs shows which of them have a log.
fn announce(app: &AppHandle) {
    let _ = app.emit("job-history-changed", ());
}
