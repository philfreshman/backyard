//! The commands behind Settings › Problem report.

use crate::{logged_status, save_window, AppState};
use backyard_core::app_log;
use backyard_core::engine::Platform;
use backyard_core::log_events;
use backyard_core::problem_report::{self, Facts, ProblemReports, Report, ReportChoice};
use backyard_core::system;
use tauri::{AppHandle, State, WebviewWindow};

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

/// The linked ones, and those whose jobs ran here before they were unlinked. A cache can be older than
/// the history.
fn known_repositories(state: &AppState) -> Vec<String> {
    // Without readable links, the report still finds the repositories that the log names.
    let links = state.linker.links().unwrap_or_default();
    let linked = links.into_iter().flat_map(|link| link.repositories);
    let with_caches = state.caches.dates.repositories().unwrap_or_default();
    let known = linked.chain(state.history.repositories());
    known.chain(with_caches).collect()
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
    save_window::save_text(window, problem_report::file_name(), text).await
}

/// Logs an error that a command gave the window, which only shows it for a moment.
#[tauri::command]
pub fn log_failure(command: String, error: String) {
    log_events::command_failed(&command, &error);
}
