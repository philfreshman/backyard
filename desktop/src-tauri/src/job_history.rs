//! Shows the history of jobs and runs to the window.

use crate::{notifications, now_ms, AppState};
use backyard_core::history::HistoryView;
use tauri::{AppHandle, Emitter, State};

/// Every job and run of the last months, for the page with the runs.
#[tauri::command]
pub fn job_history(state: State<'_, AppState>) -> HistoryView {
    state.history.view(now_ms())
}

/// The window asks for the history itself, and only while it shows it.
pub fn announce(app: &AppHandle) {
    let _ = app.emit("job-history-changed", ());
    notifications::send_due(app);
}
