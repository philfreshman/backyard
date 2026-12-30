//! Keeps the images and caches below the maximum that the user set.

use crate::{load_settings, now_ms, AppState};
use backyard_core::cache::AppCaches;
use backyard_core::image_pulls::ImagePulls;
use backyard_core::jobs::DockerEngines;
use backyard_core::space_limit::{Setup, SpaceLimit, SpaceWakes, QUIET_AFTER_START};
use std::sync::Arc;
use tauri::{AppHandle, Emitter, Manager};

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
    SpaceLimit::new(setup, move || {
        let _ = app.emit("images-changed", ());
        let _ = app.emit("caches-changed", ());
    })
}

/// It doesn't count as work, so an update of the app or of the images doesn't wait for it.
pub fn run(app: &AppHandle) {
    let limit = app.state::<AppState>().space_limit.clone();
    tauri::async_runtime::spawn(async move { limit.run().await });
}
