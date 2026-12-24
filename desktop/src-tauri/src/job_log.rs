//! Follows the logs of the jobs and shows them to the window. The errors here have no log text in
//! them, because the window reports them to the app's log.

use crate::AppState;
use backyard_core::executor::DockerContainers;
use backyard_core::job_log::{DockerLogs, EarlierLines, Followed, JobLogView, WantedLines};
use bollard::Docker;
use tauri::State;

const NO_LOG: &str = "The log of this job isn't kept any more.";

/// The jobs whose log the window can show.
#[tauri::command]
pub fn job_logs(state: State<'_, AppState>) -> Vec<u64> {
    state.job_logs.job_ids()
}

/// The steps of a job, and the lines of one of them.
#[tauri::command]
pub fn job_log(
    state: State<'_, AppState>,
    job_id: u64,
    wanted: WantedLines,
) -> Result<JobLogView, String> {
    let view = state.job_logs.view(job_id, wanted);
    view.ok_or_else(|| NO_LOG.to_string())
}

/// The lines just before number `before`.
#[tauri::command]
pub fn earlier_log_lines(
    state: State<'_, AppState>,
    job_id: u64,
    step: usize,
    before: u64,
) -> Result<EarlierLines, String> {
    let lines = state.job_logs.earlier(job_id, step, before);
    lines.ok_or_else(|| NO_LOG.to_string())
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
