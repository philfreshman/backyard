//! Keeps the history of jobs and runs up to date and shows it to the window.

use crate::{notifications, now_ms, AppState};
use backyard_core::connection::{JobAssignment, WorkerEvent};
use backyard_core::executor::JobReport;
use backyard_core::history::HistoryView;
use tauri::{AppHandle, Emitter, Manager, State};

/// Every job and run of the last months, for the page with the runs.
#[tauri::command]
pub fn job_history(state: State<'_, AppState>) -> HistoryView {
    state.history.view(now_ms())
}

/// Records what the worker says, and tells it what needn't be sent again.
pub fn on_event(app: &AppHandle, event: &WorkerEvent) {
    let state = app.state::<AppState>();
    if let Some(receipt) = state.history.on_event(event, now_ms()) {
        // Nobody listening only means the app is shutting down.
        let _ = state.to_worker.send(receipt.into());
    }
    if matches!(
        event,
        WorkerEvent::Job(_) | WorkerEvent::JobStatus(_) | WorkerEvent::RunRefused(_)
    ) {
        announce(app);
    }
}

pub fn job_ended(app: &AppHandle, job: &JobAssignment, report: &JobReport) {
    app.state::<AppState>()
        .history
        .job_ended(job.job_id, report.outcome, &report.detail, now_ms());
    announce(app);
}

/// The window asks for the history itself, and only while it shows it.
fn announce(app: &AppHandle) {
    let _ = app.emit("job-history-changed", ());
    notifications::send_due(app);
}
