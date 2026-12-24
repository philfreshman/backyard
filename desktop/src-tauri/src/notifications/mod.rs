//! Shows the notifications for the results of jobs, and opens the job when one is clicked. Which
//! results count, and the words, are up to `backyard_core::notifications`.

#[cfg(target_os = "macos")]
#[path = "macos.rs"]
mod system;
#[cfg(not(target_os = "macos"))]
#[path = "plugin.rs"]
mod system;

use crate::{load_settings, now_ms, open_in_browser, show_dashboard, AppState};
use backyard_core::log_events;
use backyard_core::notifications;
use backyard_core::settings::NotifyWhen;
use serde::Serialize;
use std::collections::BTreeMap;
use std::sync::Mutex;
use tauri::{AppHandle, Emitter, Manager, State};

/// Whether the system lets the app show notifications.
#[derive(Clone, Copy, Serialize)]
#[serde(rename_all = "camelCase")]
#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
pub enum Permission {
    Allowed,
    /// The system asks the user when the first notification comes.
    NotAsked,
    Denied,
    /// The system doesn't tell.
    Unknown,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct NotificationSettings {
    /// Only the repositories for which the user chose something.
    repositories: BTreeMap<String, NotifyWhen>,
    permission: Permission,
}

/// The job whose notification was clicked, until the window has opened it. A click can start the
/// app, and then the window isn't listening yet.
#[derive(Default)]
pub struct JobToOpen(Mutex<Option<u64>>);

/// Listens to clicks. Asks the user for nothing.
pub fn start(app: &AppHandle) -> tauri::Result<()> {
    app.manage(JobToOpen::default());
    let clicked = app.clone();
    system::start(app, move |job_id| open_job(&clicked, job_id))
}

/// Shows a notification for each result that came since the last call and that the user wants to
/// hear of.
pub fn send_due(app: &AppHandle) {
    let state = app.state::<AppState>();
    let settings = match load_settings(&state) {
        Ok(settings) => settings,
        Err(error) => {
            log_events::notifications_off(error);
            return;
        }
    };
    for notification in notifications::due(&state.history, &settings, now_ms()) {
        system::send(app, notification);
    }
}

fn open_job(app: &AppHandle, job_id: u64) {
    *app.state::<JobToOpen>().0.lock().unwrap() = Some(job_id);
    show_dashboard(app);
    let _ = app.emit("job-to-open", ());
}

/// The job to open because its notification was clicked, once.
#[tauri::command]
pub fn take_job_to_open(clicked: State<'_, JobToOpen>) -> Option<u64> {
    clicked.0.lock().unwrap().take()
}

#[tauri::command]
pub async fn notification_settings(
    state: State<'_, AppState>,
) -> Result<NotificationSettings, String> {
    Ok(NotificationSettings {
        repositories: load_settings(&state)?.notifications,
        permission: system::permission().await,
    })
}

#[tauri::command]
pub fn set_notifications(
    state: State<'_, AppState>,
    repository: String,
    when: NotifyWhen,
) -> Result<(), String> {
    let file = state.settings.lock().unwrap();
    let mut settings = file.load().map_err(|e| e.to_string())?;
    settings.set_notifications(&repository, when);
    file.save(&settings).map_err(|e| e.to_string())
}

/// Opens the page of the system's settings where the user can allow notifications.
#[tauri::command]
pub fn open_notification_settings(app: AppHandle) -> Result<(), String> {
    let page = system::settings_page(&app.config().identifier)
        .ok_or("Backyard can't open the settings of this system")?;
    open_in_browser(&app, &page)
}
