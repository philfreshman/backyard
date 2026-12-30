//! Keeps the images and caches below the maximum that the user set.

use crate::{load_settings, now_ms, AppState};
use backyard_core::cache::AppCaches;
use backyard_core::image_pulls::ImagePulls;
use backyard_core::jobs::DockerEngines;
use backyard_core::space::{ItemKey, Usage};
use backyard_core::space_limit::{
    Setup, SpaceLimit, SpaceView, SpaceWakes, TightDownload, QUIET_AFTER_START,
};
use std::sync::Arc;
use tauri::{AppHandle, Emitter, Manager, State};

/// How much space the images and caches take up, and what goes next.
#[tauri::command]
pub async fn space_limit(state: State<'_, AppState>) -> Result<SpaceView, String> {
    state.space_limit.view().await
}

/// What would go now with another maximum.
#[tauri::command]
pub async fn preview_max_space(state: State<'_, AppState>, maximum: u64) -> Result<Usage, String> {
    state.space_limit.preview(maximum).await
}

/// Sets the maximum, or none. If something would go that the user wasn't `shown`, it isn't saved, and
/// the answer is what the user has to confirm instead.
#[tauri::command]
pub async fn set_max_space(
    app: AppHandle,
    state: State<'_, AppState>,
    maximum: Option<u64>,
    shown: Vec<ItemKey>,
) -> Result<Option<Usage>, String> {
    let limit = &state.space_limit;
    let to_confirm = limit.save(&state.settings, maximum, &shown).await?;
    if to_confirm.is_none() {
        announce(&app);
    }
    Ok(to_confirm)
}

/// What the user should know before the image with these names is downloaded.
#[tauri::command]
pub async fn tight_download(
    state: State<'_, AppState>,
    names: Vec<String>,
) -> Result<Option<TightDownload>, String> {
    Ok(state.space_limit.tight_download(&names).await)
}

/// Tells the window that images or caches went, or that others go next.
pub fn announce(app: &AppHandle) {
    let _ = app.emit("images-changed", ());
    let _ = app.emit("caches-changed", ());
}

/// The limit, of whose removals the window hears.
pub fn follow(
    app: &AppHandle,
    image_pulls: Arc<ImagePulls>,
    caches: Arc<AppCaches>,
    wakes: SpaceWakes,
) -> SpaceLimit<DockerEngines> {
    let (settings_of, app) = (app.clone(), app.clone());
    let setup = Setup {
        engines: DockerEngines,
        settings: Box::new(move || load_settings(&settings_of.state::<AppState>())),
        image_pulls,
        caches,
        wakes,
        quiet_for: QUIET_AFTER_START,
        now: now_ms,
    };
    SpaceLimit::new(setup, move || announce(&app))
}

/// It doesn't count as work, so an update of the app or of the images doesn't wait for it.
pub fn run(app: &AppHandle) {
    let limit = app.state::<AppState>().space_limit.clone();
    tauri::async_runtime::spawn(async move { limit.run().await });
}
