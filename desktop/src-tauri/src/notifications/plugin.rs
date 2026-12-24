//! Notifications on Windows and Linux, which ask for no permission.

use super::Permission;
use backyard_core::notifications::JobNotification;
use backyard_core::{app_log, log_events};
use tauri::AppHandle;
use tauri_plugin_notification::NotificationExt;

/// Where a notification keeps the ID of its job. Its own ID is too small for it.
const JOB_ID: &str = "jobId";
/// What the plugin calls a click on the notification itself.
const CLICK: &str = "tap";

pub fn start(app: &AppHandle, on_click: impl Fn(u64) + Send + Sync + 'static) -> tauri::Result<()> {
    app.plugin(tauri_plugin_notification::init())?;
    let listening = app.notification().on_action(move |action| {
        let job_id = action
            .notification()
            .and_then(|notification| notification.extra().get(JOB_ID)?.as_u64());
        if let (CLICK, Some(job_id)) = (action.action_id(), job_id) {
            on_click(job_id);
        }
    });
    if let Err(error) = listening {
        app_log::warn(format_args!(
            "notifications: a click won't open the job, {error}"
        ));
    }
    Ok(())
}

pub fn send(app: &AppHandle, notification: JobNotification) {
    let shown = app
        .notification()
        .builder()
        .title(notification.title)
        .body(notification.body)
        .extra(JOB_ID, notification.job_id)
        .show();
    if let Err(error) = shown {
        log_events::notification_failed(notification.job_id, error);
    }
}

pub async fn permission() -> Permission {
    Permission::Unknown
}

pub fn settings_page(_app_id: &str) -> Option<String> {
    None
}
