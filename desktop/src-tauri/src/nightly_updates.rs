//! Looks again and again whether the images are due for their nightly update.

use crate::{load_settings, now_ms, AppState};
use backyard_core::jobs::DockerEngines;
use backyard_core::nightly::NightlyUpdates;
use std::time::Duration;
use tauri::{AppHandle, Manager, State};

/// Short, because a timer stands still while the computer sleeps. Only the clock tells what is due.
const LOOK_INTERVAL: Duration = Duration::from_secs(5 * 60);

/// Whether the app updates its images by itself.
#[tauri::command(async)]
pub fn automatic_image_updates(state: State<'_, AppState>) -> Result<bool, String> {
    Ok(load_settings(&state)?.automatic_image_updates)
}

#[tauri::command(async)]
pub fn set_automatic_image_updates(
    state: State<'_, AppState>,
    automatic: bool,
) -> Result<(), String> {
    let changed = nightly_updates(&state).set_automatic(automatic, now_ms());
    changed.map_err(|e| e.to_string())
}

pub fn run_regularly(app: AppHandle) {
    tauri::async_runtime::spawn(async move {
        loop {
            tokio::time::sleep(LOOK_INTERVAL).await;
            let state = app.state::<AppState>();
            nightly_updates(&state).run_if_due(now_ms()).await;
        }
    });
}

fn nightly_updates(state: &AppState) -> NightlyUpdates<'_, DockerEngines> {
    NightlyUpdates {
        engines: &DockerEngines,
        settings: &state.settings,
        pulls: &state.image_pulls,
        activity: &state.activity,
    }
}
