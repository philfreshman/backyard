//! Lets the window add images to the list in Settings, and take them out again.

use crate::{engine_in_use, load_settings, AppState};
use backyard_core::activity::Work;
use backyard_core::image_check::Addition;
use backyard_core::image_pulls::PulledFor;
use backyard_core::images;
use tauri::{AppHandle, Emitter, State};

/// Adds the image if a job can start in it, which takes minutes to find out. An error says why
/// nobody knows.
#[tauri::command]
pub async fn add_image(
    app: AppHandle,
    state: State<'_, AppState>,
    name: String,
) -> Result<Addition, String> {
    let _work = state.activity.begin(Work::ImageDownload);
    let check = state.image_checks.begin().map_err(|e| e.to_string())?;
    let engine = engine_in_use(&state).await?;
    let images = engine.images(&state.image_pulls, PulledFor::Check);
    let addition = check
        .add(&name, &state.settings, images, &engine.containers)
        .await;
    // Only now may the image go again.
    state.space_limit.wake();
    let addition = addition.map_err(|e| e.to_string())?;
    if let Addition::Added { .. } = addition {
        announce(&app, &state)?;
    }
    Ok(addition)
}

/// Ends the check that is running, if there is one.
#[tauri::command]
pub fn cancel_image_check(state: State<'_, AppState>) {
    state.image_checks.cancel();
}

/// Takes an image out of the list. The image itself stays on the engine.
#[tauri::command]
pub fn remove_added_image(
    app: AppHandle,
    state: State<'_, AppState>,
    reference: String,
) -> Result<(), String> {
    let change = state.settings.change(|settings| {
        settings.remove_image(&reference);
        Ok(())
    });
    change.map_err(|e| e.to_string())?;
    announce(&app, &state)
}

/// Tells the window about the new list: Settings shows it, and the dashboard suggests its images.
fn announce(app: &AppHandle, state: &AppState) -> Result<(), String> {
    let _ = app.emit("images-changed", ());
    let added = load_settings(state)?.added_images;
    let _ = app.emit("suggested-images-changed", images::suggested_images(&added));
    Ok(())
}
