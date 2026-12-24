//! The commands behind Settings › Problem report.

use crate::{logged_status, AppState};
use backyard_core::app_log;
use backyard_core::engine::Platform;
use backyard_core::log_events;
use backyard_core::problem_report::{self, Facts, ProblemReports, Report, ReportChoice};
use backyard_core::system;
use rfd::{AsyncFileDialog, FileHandle};
use tauri::{AppHandle, State, WebviewWindow};
use tokio::sync::oneshot;

/// Puts a report together, for the user to look at first.
#[tauri::command]
pub async fn prepare_problem_report(
    app: AppHandle,
    state: State<'_, AppState>,
    reports: State<'_, ProblemReports>,
) -> Result<Report, String> {
    let settings = crate::load_settings(&state);
    let choice = settings.clone().unwrap_or_default().engine;
    let engine = logged_status(choice).await;
    Ok(reports.prepare(Facts {
        app_version: app.package_info().version.to_string(),
        system: system::name(),
        status: *state.status.borrow(),
        engine,
        settings,
        log: app_log::read(),
        repositories: known_repositories(&state),
        home: Platform::current().home,
    }))
}

/// The linked ones, and those whose jobs ran here before they were unlinked.
fn known_repositories(state: &AppState) -> Vec<String> {
    // Without readable links, the report still finds the repositories that the log names.
    let links = state.linker.links().unwrap_or_default();
    let linked = links.into_iter().flat_map(|link| link.repositories);
    linked.chain(state.history.repositories()).collect()
}

/// Saves what the user saw and chose. Returns the name of the file, or nothing if the user
/// cancelled.
#[tauri::command]
pub async fn save_problem_report(
    window: WebviewWindow,
    reports: State<'_, ProblemReports>,
    choice: ReportChoice,
) -> Result<Option<String>, String> {
    let text = reports.file(&choice).map_err(|e| e.to_string())?;
    let Some(file) = ask_where_to_save(window).await? else {
        return Ok(None);
    };
    std::fs::write(file.path(), text).map_err(|e| e.to_string())?;
    Ok(Some(file.file_name()))
}

async fn ask_where_to_save(window: WebviewWindow) -> Result<Option<FileHandle>, String> {
    let (opened, answer) = oneshot::channel();
    let parent = window.clone();
    // macOS and GTK only open windows on the main thread. The answer is awaited here, because
    // the app stands still for as long as that thread waits.
    window
        .run_on_main_thread(move || {
            let answer = AsyncFileDialog::new()
                .set_parent(&parent)
                .set_file_name(problem_report::file_name())
                .add_filter("Text", &["txt"])
                .save_file();
            let _ = opened.send(answer);
        })
        .map_err(|e| e.to_string())?;
    Ok(answer.await.map_err(|e| e.to_string())?.await)
}

/// Logs an error that a command gave the window, which only shows it for a moment.
#[tauri::command]
pub fn log_failure(command: String, error: String) {
    log_events::command_failed(&command, &error);
}
